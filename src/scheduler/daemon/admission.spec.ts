import { describe, expect, it } from 'vitest';
import { fakePolicy, keyOf } from '../contract/fakes.js';
import {
  STALL_MS,
  type PolicyInput,
  type SchedulerMessage,
  type UnitEstimate,
  type WaitReason
} from '../contract/index.js';
import { fitFifo } from '../policy/fit-fifo.js';
import { throughput } from '../policy/throughput.js';
import { FIRST_TICK_MS } from './sampling.js';
import { harness, type TestClient } from './testing.js';

type Queued = Extract<SchedulerMessage, { type: 'queued' }>;

function queued(sent: SchedulerMessage[]): Queued[] {
  return sent.filter((m): m is Queued => m.type === 'queued');
}

function statusOf(c: { sent: SchedulerMessage[]; send(m: unknown): void }) {
  c.send({ type: 'status' });
  const m = c.sent.at(-1);
  if (m?.type !== 'status') throw new Error(`expected status, got ${JSON.stringify(m)}`);
  return m.status;
}

const needing = (peakBytes: number): UnitEstimate => ({
  samples: 3,
  peakBytes,
  durationMs: 60_000,
  soloDurationMs: null,
  cpuCores: null,
  peakCores: 1
});

const ceiling: WaitReason = { kind: 'ceiling', running: 0, max: 1 };

describe('admission step', () => {
  it('grants in arrival order of requests, not of wants', async () => {
    const h = harness({ ready: false });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue([{}, {}]);
    const rb = b.enqueue([{}]);
    b.want(rb, 0);
    a.want(ra, 0);
    h.core.ready(h.history);
    expect(a.grants()).toEqual([
      {
        type: 'grant',
        grantId: 'g1',
        requestId: ra,
        unitIndex: 0,
        attempt: 1,
        telemetryPath: expect.stringMatching(/\/g1\.jsonl$/)
      }
    ]);
    expect(b.grants()).toEqual([]);
    await h.advance(5000);
    expect(b.grants().map((g) => g.grantId)).toEqual(['g2']);
  });

  it('logs a grant with its wait and the grants alongside it', async () => {
    const h = harness({ ready: false });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0);
    await h.advance(3000);
    b.want(rb, 0);
    h.core.ready(h.history);
    await h.advance(5000);
    expect(h.records('grant').map((g) => [g.grantId, g.waitMs, g.alongside, g.exclusive])).toEqual([
      ['g1', 3000, [], false],
      ['g2', 1500, ['g1'], false]
    ]);
  });

  it('admits nothing before ready, then admits the wants received earlier', () => {
    const h = harness({ ready: false });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    expect(a.grants()).toEqual([]);
    expect(h.records('decision')).toEqual([]);
    h.core.ready(h.history);
    expect(a.grants().map((g) => g.requestId)).toEqual([ra]);
  });

  it('admits nothing while an exclusive grant is held', () => {
    const seen: PolicyInput[] = [];
    const h = harness({
      policy: fakePolicy((i) => {
        seen.push(i);
        return { admit: i.waiting[0]?.id ?? null };
      })
    });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0, { exclusive: true });
    b.want(rb, 0);
    expect(a.grants()).toHaveLength(1);
    expect(b.grants()).toEqual([]);
    expect(queued(b.sent).at(-1)?.reason).toEqual({ kind: 'exclusive', role: 'other', running: 1 });
    expect(seen.at(-1)?.waiting).toEqual([]);
    expect(seen.at(-1)?.running.map((r) => r.exclusive)).toEqual([true]);
  });

  it('holds back an exclusive first attempt and everything behind it while a grant is held', () => {
    const h = harness();
    const [a, d, b, c] = [h.client(), h.client(), h.client(), h.client()];
    for (const x of [a, d, b, c]) x.hello();
    const ra = a.enqueue();
    const rd = d.enqueue();
    const rb = b.enqueue();
    const rc = c.enqueue();
    a.want(ra, 0);
    expect(a.grants()).toHaveLength(1);
    b.want(rb, 0, { exclusive: true });
    expect(b.grants()).toEqual([]);
    expect(queued(b.sent).at(-1)?.reason).toEqual({ kind: 'exclusive', role: 'self', running: 1 });
    c.want(rc, 0);
    expect(c.grants()).toEqual([]);
    expect(queued(c.sent).at(-1)?.reason).toEqual({ kind: 'exclusive', role: 'other', running: 1 });
    d.want(rd, 0);
    expect(d.grants().map((g) => g.requestId)).toEqual([rd]);
    expect(b.grants()).toEqual([]);
    expect(c.grants()).toEqual([]);
  });

  it('gives one request one grant at a time', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue([{}, {}]);
    a.want(ra, 0);
    expect(a.grants()).toHaveLength(1);
    a.take();
    a.want(ra, 1);
    expect(a.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
  });

  it('admits nothing and reports when the policy throws', () => {
    const h = harness({
      policy: fakePolicy((i) => {
        if (i.waiting.length > 0) throw new Error('boom');
        return {};
      })
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toContain('boom');
    expect(a.grants()).toEqual([]);
    expect(h.records('decision')).toEqual([]);
  });

  it('admits nothing and reports when the policy names an unknown id', () => {
    const h = harness({
      policy: fakePolicy((i) => ({ admit: i.waiting.length > 0 ? 'nope' : null }))
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    expect(h.errors).toHaveLength(1);
    expect(a.grants()).toEqual([]);
    expect(h.records('decision')).toEqual([]);
  });

  it('gives each unit its estimate from the history', () => {
    const estimate: UnitEstimate = {
      samples: 3,
      peakBytes: 1000,
      durationMs: 50,
      soloDurationMs: null,
      cpuCores: 1.5
    };
    const seen: PolicyInput[] = [];
    const h = harness({
      estimates: { [keyOf({ repo: 'r', label: 'u1', variant: '' })]: estimate },
      policy: fakePolicy((i) => {
        seen.push(i);
        return { admit: i.waiting[0]?.id ?? null };
      })
    });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    a.want(a.enqueue(), 0);
    expect(seen.find((i) => i.waiting.length > 0)?.waiting[0]?.estimate).toEqual(estimate);
    b.want(b.enqueue(), 0);
    const last = seen.at(-1);
    expect(last?.running[0]?.estimate).toEqual(estimate);
    expect(last?.waiting[0]?.estimate).toBeNull();
  });

  it('passes params to the policy unchanged', () => {
    const seen: PolicyInput[] = [];
    const h = harness({
      params: { memFraction: 0.5 },
      policy: fakePolicy((i) => {
        seen.push(i);
        return {};
      })
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    expect(seen[0]?.params).toEqual({ memFraction: 0.5 });
  });

  it('sends queued when a reason changes, and not again while it stays', async () => {
    let reason: WaitReason = ceiling;
    const h = harness({
      policy: fakePolicy((i) => ({
        reasons: Object.fromEntries(i.waiting.map((w) => [w.id, reason]))
      }))
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    expect(queued(a.sent)).toHaveLength(1);
    await h.advance(5000);
    expect(queued(a.sent)).toHaveLength(1);
    reason = { kind: 'ceiling', running: 0, max: 2 };
    await h.advance(5000);
    expect(queued(a.sent).map((q) => q.reason)).toEqual([
      ceiling,
      { kind: 'ceiling', running: 0, max: 2 }
    ]);
  });

  describe('a wait for CPU', () => {
    const noCores = (neededCores: number, freeCores: number): WaitReason => ({
      kind: 'no-cores',
      neededCores,
      freeCores
    });
    const cpuBrake: WaitReason = { kind: 'brake', signals: ['cpu'] };

    /** One client with one want, held back for `reason`, which each step reads again. */
    function waitingFor(first: WaitReason, knows?: unknown) {
      const world = { reason: first };
      const h = harness({
        policy: fakePolicy((i) => ({
          recheckInMs: 1000,
          reasons: Object.fromEntries(i.waiting.map((w) => [w.id, world.reason]))
        }))
      });
      const c = h.client();
      c.hello(100, knows);
      c.want(c.enqueue(), 0);
      const next = async (reason: WaitReason): Promise<void> => {
        world.reason = reason;
        await h.advance(1000);
      };
      return { h, c, next, told: () => queued(c.sent).map((q) => q.reason) };
    }

    it('is told again only when a whole core changes, and status has the latest figures', async () => {
      const { c, next, told } = waitingFor(noCores(4.2, 1.1));
      await next(noCores(4.8, 1.9));
      expect(told()).toEqual([noCores(4.2, 1.1)]);
      expect(statusOf(c).waiting[0]?.reason).toEqual(noCores(4.8, 1.9));
      await next(noCores(4.8, 2));
      await next(noCores(5, 2.5));
      await next(ceiling);
      await next(noCores(5, 2.5));
      expect(told()).toEqual([
        noCores(4.2, 1.1),
        noCores(4.8, 2),
        noCores(5, 2.5),
        ceiling,
        noCores(5, 2.5)
      ]);
    });

    it.each([
      ['says nothing of what it knows', null],
      ['knows other things', ['new-thing']],
      ['says it wrongly', 'no-cores']
    ])('is a brake, told once, to a client that %s', async (_name, knows) => {
      const { c, next, told } = waitingFor(noCores(4, 1), knows);
      await next(noCores(5, 3));
      expect(told()).toEqual([cpuBrake]);
      expect(statusOf(c).waiting[0]?.reason).toEqual(cpuBrake);
    });

    it('shows in status as the client that asks knows it, whoever waits', () => {
      const { h } = waitingFor(noCores(4, 1), null);
      const other = h.client();
      other.hello();
      expect(statusOf(other).waiting[0]?.reason).toEqual(noCores(4, 1));
    });
  });

  describe('what a waiting client is told as the queue moves', () => {
    /** One client whose want each later step gives the next of these reasons. */
    async function toldOf(reasons: WaitReason[], knows?: unknown): Promise<WaitReason[]> {
      let reason = reasons[0] as WaitReason;
      const h = harness({
        policy: fakePolicy((i) => ({
          recheckInMs: 1000,
          reasons: Object.fromEntries(i.waiting.map((w) => [w.id, reason]))
        }))
      });
      const c = h.client();
      c.hello(100, knows);
      c.want(c.enqueue(), 0);
      for (const next of reasons.slice(1)) {
        reason = next;
        await h.advance(1000);
      }
      expect(statusOf(c).waiting[0]?.reason.kind).toBe(reason.kind);
      return queued(c.sent).map((q) => q.reason);
    }
    const ahead = (units: number): WaitReason => ({ kind: 'ahead', units });
    const noCores: WaitReason = { kind: 'no-cores', neededCores: 1, freeCores: 0 };
    const noRoom = (freeBytes: number): WaitReason => ({
      kind: 'no-room',
      neededBytes: 9e9,
      freeBytes
    });

    it('is not told again when only its place changes', async () => {
      expect(await toldOf([ahead(3), ahead(1), ahead(2)])).toEqual([ahead(3)]);
    });

    it('is told once of a wait for CPU while it moves in and out of first place', async () => {
      const moves = [ahead(1), noCores, ahead(1), noCores, ahead(2)];
      expect(await toldOf(moves)).toEqual([ahead(1), noCores]);
      const older = await toldOf(moves, null);
      expect(older).toEqual([ahead(1), { kind: 'brake', signals: ['cpu'] }]);
    });

    it('is told of free memory in whole gigabytes', async () => {
      const moves = [noRoom(3.1e9), noRoom(3.9e9), noRoom(2.9e9)];
      expect(await toldOf(moves)).toEqual([noRoom(3.1e9), noRoom(2.9e9)]);
    });
  });

  describe('a want with no reason', () => {
    const cases: [string, ReturnType<typeof fakePolicy>][] = [
      [
        'a policy that throws',
        fakePolicy(() => {
          throw new Error('boom');
        })
      ],
      ['a policy that names an unknown id', fakePolicy(() => ({ admit: 'nope' }))],
      ['a policy with no reasons', fakePolicy(() => ({}))]
    ];
    for (const [name, policy] of cases) {
      it(`gets no queued, and shows as ahead in status, with ${name}`, () => {
        const h = harness({ policy });
        const a = h.client();
        a.hello();
        const b = h.client();
        b.hello();
        a.want(a.enqueue(), 0);
        b.want(b.enqueue(), 0);
        expect(queued(a.sent)).toEqual([]);
        expect(queued(b.sent)).toEqual([]);
        expect(statusOf(a).waiting.map((w) => w.reason)).toEqual([
          { kind: 'ahead', units: 0 },
          { kind: 'ahead', units: 1 }
        ]);
      });
    }
  });

  it('keeps a reason, with no second queued, when a later step gives none', async () => {
    let calls = 0;
    const h = harness({
      policy: fakePolicy((i) => {
        if (i.waiting.length > 0) calls += 1;
        if (calls > 1) throw new Error('later');
        return { reasons: Object.fromEntries(i.waiting.map((w) => [w.id, ceiling])) };
      })
    });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    a.want(a.enqueue(), 0);
    await h.advance(5000);
    b.want(b.enqueue(), 0);
    expect(queued(a.sent)).toHaveLength(1);
    expect(statusOf(a).waiting[0]?.reason).toEqual(ceiling);
  });

  it('counts ahead as the earlier requests still present', async () => {
    let max = 1;
    const h = harness({
      policy: fakePolicy((i) => ({
        reasons: Object.fromEntries(
          i.waiting.map((w) => [w.id, { kind: 'ceiling', running: 0, max }])
        )
      }))
    });
    const [a, b, c] = [h.client(), h.client(), h.client()];
    for (const x of [a, b, c]) x.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    const rc = c.enqueue();
    a.want(ra, 0);
    b.want(rb, 0);
    c.want(rc, 0);
    expect(queued(c.sent).map((q) => q.ahead)).toEqual([2]);
    a.send({ type: 'cancel', requestId: ra });
    max = 2;
    await h.advance(5000);
    expect(queued(c.sent).map((q) => q.ahead)).toEqual([2, 1]);
  });

  it('logs a decision when it admits, and otherwise only on change', async () => {
    let braked: string[] = [];
    const h = harness({ policy: fakePolicy(() => ({ braked })) });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    a.want(a.enqueue(), 0);
    expect(h.records('decision')).toHaveLength(1);
    const first = h.records('decision')[0];
    expect(first?.input).toEqual({
      now: 1_000_000,
      machine: { platform: 'darwin', cores: 8, totalMemBytes: 12.8 * 1024 ** 3 },
      sample: null,
      previousSample: null,
      thrashingSince: null,
      running: [],
      waiting: [expect.objectContaining({ id: 'r1:0:1', wantedAt: 1_000_000 })],
      lastAdmissionAt: null,
      params: {}
    });
    await h.advance(5000);
    await h.advance(5000);
    expect(h.records('decision')).toHaveLength(1);
    b.want(b.enqueue(), 0);
    expect(h.records('decision')).toHaveLength(2);
    braked = ['load'];
    await h.advance(5000);
    expect(h.records('decision')).toHaveLength(3);
    expect(h.records('decision')[2]?.decision.braked).toEqual(['load']);
  });

  it('logs a decision whenever it admits', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    expect(h.records('decision').map((d) => d.decision.admit)).toEqual(['r1:0:1']);
  });

  it('runs the next step after recheckInMs', async () => {
    let calls = 0;
    const h = harness({
      policy: fakePolicy((i) => {
        if (i.waiting.length > 0) calls += 1;
        return { admit: calls >= 2 ? (i.waiting[0]?.id ?? null) : null, recheckInMs: 400 };
      })
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(399);
    expect(a.grants()).toEqual([]);
    await h.advance(1);
    expect(a.grants()).toHaveLength(1);
  });

  it('calls the policy with an empty waiting when no want is pending, and sets no recheck', async () => {
    const seen: number[] = [];
    const h = harness({
      policy: fakePolicy((i) => {
        seen.push(i.waiting.length);
        return { recheckInMs: 700 };
      })
    });
    const a = h.client();
    a.hello();
    // A step with no want pending still asks the policy.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((n) => n === 0)).toBe(true);
    const ra = a.enqueue();
    a.want(ra, 0);
    expect(seen.at(-1)).toBe(1);
    a.send({ type: 'cancel', requestId: ra });
    const calls = seen.length;
    expect(seen.at(-1)).toBe(0);
    // Nothing is held and nothing is pending: no tick runs and no recheck is set.
    await h.advance(20_000);
    expect(seen).toHaveLength(calls);
  });

  it('does not take or keep a stall note when the policy is called with no candidate', async () => {
    const h = harness({ policy: fakePolicy(() => ({ admit: null, recheckInMs: 1000 })) });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    await h.advance(STALL_MS - 1000);
    a.send({ type: 'cancel', requestId: ra });
    const rb = a.enqueue();
    a.want(rb, 0);
    await h.advance(STALL_MS - 1000);
    expect(h.records('forced')).toEqual([]);
  });

  describe('with the fit-fifo policy', () => {
    const release = (c: TestClient, grantId: string | undefined): void =>
      c.send({
        type: 'release',
        grantId,
        outcome: { state: 'passed', exitCode: 0, durationMs: 1000 }
      });

    it("grants an empty machine's first want at once, before any sample", () => {
      const h = harness({ policy: fitFifo });
      const a = h.client();
      a.hello();
      a.want(a.enqueue(), 0);
      expect(a.grants().map((g) => g.cores)).toEqual([8]);
      expect(h.records('sample')).toEqual([]);
    });

    it('starts all the waiting units that fit as soon as one makes room', async () => {
      const big = { key: { repo: 'r', label: 'big', variant: '' } };
      const small = { key: { repo: 'r', label: 'small', variant: '' } };
      const h = harness({
        policy: fitFifo,
        estimates: { [keyOf(big.key)]: needing(10e9), [keyOf(small.key)]: needing(2e9) }
      });
      const clients = [big, small, small, small].map((unit) => {
        const c = h.client();
        c.hello();
        c.want(c.enqueue([unit]), 0);
        return c;
      });
      expect(h.records('grant')).toHaveLength(1);
      release(clients[0] as TestClient, 'g1');
      await h.advance(0);
      expect(h.records('grant')).toHaveLength(4);
    });

    // Each unit needs most of the memory, so no two run together.
    it('two requests take turns', () => {
      const heavy = { key: { repo: 'r', label: 'heavy', variant: '' } };
      const h = harness({ policy: fitFifo, estimates: { [keyOf(heavy.key)]: needing(9e9) } });
      const a = h.client();
      a.hello();
      const b = h.client();
      b.hello();
      const ra = a.enqueue([heavy, heavy]);
      const rb = b.enqueue([heavy, heavy]);
      a.want(ra, 0);
      b.want(rb, 0);
      release(a, 'g1');
      a.want(ra, 1);
      release(b, 'g2');
      b.want(rb, 1);
      release(a, 'g3');
      expect(h.records('grant').map((g) => [g.requestId, g.unitIndex])).toEqual([
        [ra, 0],
        [rb, 0],
        [ra, 1],
        [rb, 1]
      ]);
    });
  });

  describe('with the throughput policy', () => {
    const unit = (label: string) => ({ key: { repo: 'r', label, variant: '' } });
    const release = (c: TestClient, grantId: string): void =>
      c.send({
        type: 'release',
        grantId,
        outcome: { state: 'passed', exitCode: 0, durationMs: 1000 }
      });

    it('keeps when a want was first held for memory, until it is granted', async () => {
      // The budget is 10.3 GB, so nothing runs beside `big`.
      const seen: PolicyInput[] = [];
      let braked = false;
      const h = harness({
        policy: {
          ...throughput,
          decide: (i) => {
            seen.push(i);
            if (!braked) return throughput.decide(i);
            const reasons = Object.fromEntries(i.waiting.map((w) => [w.id, ceiling]));
            return { admit: null, braked: [], reasons, recheckInMs: 1000 };
          }
        },
        estimates: {
          [keyOf(unit('big').key)]: needing(10e9),
          [keyOf(unit('small').key)]: needing(1e9)
        }
      });
      const a = h.client();
      a.hello();
      const b = h.client();
      b.hello();
      a.want(a.enqueue([unit('small')]), 0);
      const rb = b.enqueue([unit('big'), unit('big')]);
      const start = h.now();
      b.want(rb, 0);
      expect(seen.at(-1)?.waiting[0]?.noRoomSince).toBeNull();
      await h.advance(5000);
      braked = true;
      await h.advance(5000);
      expect(seen.at(-1)?.waiting[0]?.noRoomSince).toBe(start);
      braked = false;
      release(a, 'g1');
      expect(b.grants()).toHaveLength(1);
      b.take();
      release(b, 'g2');
      b.want(rb, 1);
      expect(seen.at(-1)?.waiting[0]?.noRoomSince).toBeNull();
    });

    it('counts a want as held for cores only from when another unit passes it', async () => {
      const seen: PolicyInput[] = [];
      const wide = { ...needing(1e9), peakCores: 7 };
      const h = harness({
        policy: {
          ...throughput,
          decide: (i) => {
            seen.push(i);
            return throughput.decide(i);
          }
        },
        estimates: {
          [keyOf(unit('wide').key)]: wide,
          [keyOf(unit('small').key)]: { ...needing(1e9), peakCores: 2 }
        }
      });
      const [a, b, c] = [h.client(), h.client(), h.client()];
      for (const client of [a, b, c]) client.hello();
      a.want(a.enqueue([unit('small')]), 0);
      b.want(b.enqueue([unit('wide')]), 0);
      await h.advance(5000);
      expect(seen.at(-1)?.waiting[0]?.noRoomSince).toBeNull();
      const passed = h.now();
      c.want(c.enqueue([unit('small')]), 0);
      expect(c.grants()).toHaveLength(1);
      await h.advance(5000);
      expect(seen.at(-1)?.waiting[0]?.noRoomSince).toBe(passed);
    });

    it('lets a stream of small units pass a large one for five minutes only', async () => {
      const h = harness({
        policy: throughput,
        estimates: {
          [keyOf(unit('big').key)]: needing(10e9),
          [keyOf(unit('small').key)]: needing(1e9)
        }
      });
      const small = h.client();
      small.hello();
      const big = h.client();
      big.hello();
      const ask = () => small.want(small.enqueue([unit('small')]), 0);
      ask();
      ask();
      big.want(big.enqueue([unit('big')]), 0);
      const start = h.now();
      // One small unit ends every 20 seconds, and another is asked for at once.
      let next = 1;
      while (big.grants().length === 0 && h.now() < start + 600_000) {
        await h.advance(20_000);
        release(small, small.grants()[next - 1]?.grantId ?? 'none');
        next += 1;
        ask();
      }
      expect(big.grants()).toHaveLength(1);
      expect(h.now() - start).toBeLessThanOrEqual(340_000);
      expect(h.now() - start).toBeGreaterThan(300_000);
    });

    it('shares between worktrees, by directory for a request that names none', async () => {
      const labels = ['a1', 'a2', 'b1', 'b2'];
      const h = harness({
        policy: throughput,
        ready: false,
        estimates: Object.fromEntries(labels.map((l) => [keyOf(unit(l).key), needing(1e9)]))
      });
      const c = h.client();
      c.hello();
      const ask = (label: string, cwd: string, worktree?: string) =>
        c.want(c.enqueue([{ ...unit(label), cwd }], { worktree }), 0);
      ask('a1', '/a/one', '/a');
      ask('a2', '/a/two', '/a');
      ask('b1', '/b');
      ask('b2', '/b');
      h.core.ready(h.history);
      await h.advance(0);
      const order = h.records('grant').map((g) => g.unit.key.label);
      expect(order).toEqual(['a1', 'b1', 'a2', 'b2']);
    });

    it('tells a client what the step after an admission says, not what that one said', async () => {
      const h = harness({ policy: throughput, ready: false });
      const c = h.client();
      c.hello();
      c.want(c.enqueue(), 0);
      c.want(c.enqueue(), 0);
      h.core.ready(h.history);
      await h.advance(0);
      expect(queued(c.sent).map((q) => q.reason.kind)).toEqual(['no-room']);
    });
  });

  it('treats an admit id returned for an empty waiting as not a candidate', () => {
    const h = harness({ policy: fakePolicy(() => ({ admit: 'r1:0:1' })) });
    const a = h.client();
    a.hello();
    expect(h.errors.length).toBeGreaterThan(0);
    expect(h.errors.every((e) => e.includes('not a candidate'))).toBe(true);
    expect(h.records('decision')).toEqual([]);
  });

  describe('a brake that holds nothing back', () => {
    function braking() {
      const calls: number[] = [];
      const policy = fakePolicy((i: PolicyInput) => {
        calls.push(i.waiting.length);
        return {
          admit: i.running.length === 0 ? (i.waiting[0]?.id ?? null) : null,
          braked: i.waiting.length > 0 && i.running.length > 0 ? ['x'] : [],
          recheckInMs: 700
        };
      });
      return { calls, policy };
    }

    for (const how of ['cancelled', 'its connection closes'] as const) {
      it(`ends when the braked want is ${how === 'cancelled' ? 'cancelled' : how}`, async () => {
        const { calls, policy } = braking();
        const h = harness({ policy });
        const a = h.client();
        a.hello();
        const b = h.client();
        b.hello();
        a.want(a.enqueue(), 0);
        const rb = b.enqueue();
        b.want(rb, 0);
        expect(statusOf(a).braked).toEqual(['x']);
        // A tick has just run, so the next one is 2000 ms away.
        await h.advance(FIRST_TICK_MS);
        const logged = h.records('decision').length;
        const before = calls.length;
        if (how === 'cancelled') b.send({ type: 'cancel', requestId: rb });
        else b.drop();
        expect(calls.slice(before)).toEqual([0]);
        const decisions = h.records('decision');
        expect(decisions).toHaveLength(logged + 1);
        expect(decisions.at(-1)?.decision.braked).toEqual([]);
        expect(decisions.at(-1)?.input.waiting).toEqual([]);
        expect(statusOf(a).braked).toEqual([]);
        // No recheck is set: only the tick (2000 ms after the last) runs the step again.
        await h.advance(1999);
        expect(calls.slice(before)).toEqual([0]);
        await h.advance(1);
        expect(calls.slice(before)).toEqual([0, 0]);
      });
    }
  });

  it('marks a grant made from an exclusive want as exclusive', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0, { exclusive: true });
    expect(h.records('grant').map((g) => g.exclusive)).toEqual([true]);
  });
});

describe('the allowance', () => {
  const grantOne = (cores: number | undefined) => {
    const h = harness({
      policy: fakePolicy((i) => ({
        admit: i.waiting[0]?.id ?? null,
        ...(cores === undefined ? {} : { cores })
      }))
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    return { message: a.grants()[0], record: h.records('grant')[0] };
  };

  it("carries the decision's cores in the grant message and the log record", () => {
    const { message, record } = grantOne(5);
    expect(message?.cores).toBe(5);
    expect(record?.cores).toBe(5);
  });

  it('leaves cores out when the decision has none', () => {
    const { message, record } = grantOne(undefined);
    expect(message).not.toHaveProperty('cores');
    expect(record).not.toHaveProperty('cores');
  });

  it('leaves cores out of a forced grant', async () => {
    const h = harness({ policy: fakePolicy(() => ({ admit: null, cores: 5, recheckInMs: 500 })) });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(STALL_MS);
    expect(h.records('forced')).toHaveLength(1);
    expect(a.grants()[0]).not.toHaveProperty('cores');
    expect(h.records('grant')[0]).not.toHaveProperty('cores');
  });
});
