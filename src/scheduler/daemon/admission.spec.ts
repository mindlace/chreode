import { describe, expect, it } from 'vitest';
import { fakePolicy, keyOf } from '../contract/fakes.js';
import {
  STALL_MS,
  type PolicyInput,
  type SchedulerMessage,
  type UnitEstimate,
  type WaitReason
} from '../contract/index.js';
import { FIRST_TICK_MS } from './sampling.js';
import { harness } from './testing.js';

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

  it('keeps apart two units that share a holds entry', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue([{ holds: ['db'] }]);
    const rb = b.enqueue([{ holds: ['gpu', 'db'] }]);
    a.want(ra, 0);
    b.want(rb, 0);
    expect(b.grants()).toEqual([]);
    expect(b.sent.at(-1)).toEqual({
      type: 'queued',
      requestId: rb,
      ahead: 1,
      reason: { kind: 'holds', resource: 'db', heldBy: { repo: 'r', label: 'u1', variant: '' } }
    });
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
      machine: { platform: 'darwin', cores: 8, totalMemBytes: 16 * 1024 ** 3 },
      sample: null,
      previousSample: null,
      running: [],
      waiting: [expect.objectContaining({ id: 'r1:0:1', wantedAt: 1_000_000 })],
      lastAdmissionAt: null,
      outsideCores: null,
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

  it('forces nothing while the policy waits on purpose, and starts the stall clock after', async () => {
    let deliberate = true;
    const h = harness({
      policy: fakePolicy(() => ({
        admit: null,
        recheckInMs: 1000,
        ...(deliberate ? { deliberate } : {})
      }))
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(STALL_MS * 3);
    expect(h.records('forced')).toEqual([]);
    expect(a.grants()).toEqual([]);
    deliberate = false;
    // The first step that is not deliberate starts the clock, at most a recheck from now.
    await h.advance(STALL_MS - 1);
    expect(h.records('forced')).toEqual([]);
    await h.advance(1001);
    expect(h.records('forced')).toHaveLength(1);
    expect(a.grants()).toHaveLength(1);
  });

  it('counts the time the first in the queue waits on purpose, and no other time', async () => {
    let deliberate = true;
    let last: PolicyInput | null = null;
    const h = harness({
      policy: fakePolicy((i) => {
        if (i.waiting.length > 0) last = i;
        return { admit: null, recheckInMs: 100, ...(deliberate ? { deliberate } : {}) };
      })
    });
    const waited = (): unknown => last?.waiting.map((w) => w.busyWaitedMs);
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    b.want(b.enqueue(), 0);
    expect(waited()).toEqual([0, 0]);
    await h.advance(1000);
    expect(waited()).toEqual([1000, 0]);
    deliberate = false;
    await h.advance(100);
    expect(waited()).toEqual([1100, 0]);
    await h.advance(1000);
    expect(waited()).toEqual([1100, 0]);
    deliberate = true;
    a.send({ type: 'cancel', requestId: ra });
    await h.advance(300);
    expect(waited()).toEqual([300]);
  });

  describe('the order of the queue', () => {
    /** The older request A runs beside or before a wait of B; `ids` is the queue the policy saw. */
    function twoRequests() {
      let ids: string[] = [];
      let open = true;
      const h = harness({
        policy: fakePolicy((i) => {
          ids = i.waiting.map((w) => w.id);
          return { admit: open ? (i.waiting[0]?.id ?? null) : null, recheckInMs: 100 };
        })
      });
      const [a, b, c] = [h.client(), h.client(), h.client()];
      for (const client of [a, b, c]) client.hello();
      a.enqueue([{}, {}], { requestId: 'A' });
      b.enqueue([{}, {}], { requestId: 'B' });
      c.enqueue([{}, {}], { requestId: 'C' });
      a.want('A', 0);
      open = false;
      const release = (grantId: string): void =>
        a.send({
          type: 'release',
          grantId,
          outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
        });
      return { h, a, b, c, release, ids: () => ids };
    }

    it('puts wants from before the machine emptied first, each group in arrival order', async () => {
      const { h, a, b, c, release, ids } = twoRequests();
      c.want('C', 0);
      await h.advance(5);
      b.want('B', 0);
      await h.advance(5);
      release('g1');
      a.want('A', 1);
      expect(ids()).toEqual(['B:0:1', 'C:0:1', 'A:1:1']);
      await h.advance(300);
      expect(ids()).toEqual(['B:0:1', 'C:0:1', 'A:1:1']);
    });

    it('counts a want made at the time of the release as made after it', async () => {
      const { h, a, b, c, release, ids } = twoRequests();
      c.want('C', 0);
      await h.advance(5);
      b.want('B', 0);
      release('g1');
      a.want('A', 1);
      expect(ids()).toEqual(['C:0:1', 'A:1:1', 'B:0:1']);
    });

    it('is arrival order beside a running unit, whatever came before', async () => {
      let ids: string[] = [];
      const h = harness({
        policy: fakePolicy((i) => {
          ids = i.waiting.map((w) => w.id);
          return { admit: i.running.length === 0 ? (i.waiting[0]?.id ?? null) : null };
        })
      });
      const [a, b, c] = [h.client(), h.client(), h.client()];
      for (const client of [a, b, c]) client.hello();
      a.enqueue([{}, {}], { requestId: 'A' });
      b.enqueue([{}], { requestId: 'B' });
      c.enqueue([{}], { requestId: 'C' });
      a.want('A', 0);
      b.want('B', 0);
      c.want('C', 0);
      await h.advance(5);
      a.send({
        type: 'release',
        grantId: 'g1',
        outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
      });
      expect(b.grants()).toHaveLength(1);
      a.want('A', 1);
      // C has waited since before the machine emptied, but B runs now.
      expect(ids).toEqual(['A:1:1', 'C:0:1']);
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

    it('ends when a rerun want arrives', async () => {
      const { calls, policy } = braking();
      const h = harness({ policy });
      const a = h.client();
      a.hello();
      const b = h.client();
      b.hello();
      const c = h.client();
      c.hello();
      a.want(a.enqueue(), 0);
      b.want(b.enqueue(), 0);
      const rc = c.enqueue();
      expect(statusOf(a).braked).toEqual(['x']);
      const before = calls.length;
      c.want(rc, 0, { attempt: 2 });
      expect(calls.slice(before)).toEqual([0]);
      expect(h.records('decision').at(-1)?.decision.braked).toEqual([]);
      expect(h.records('decision').at(-1)?.input.waiting).toEqual([]);
      expect(statusOf(a).braked).toEqual([]);
      a.send({
        type: 'release',
        grantId: 'g1',
        outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
      });
      expect(c.grants().map((g) => g.attempt)).toEqual([2]);
      expect(statusOf(a).braked).toEqual([]);
      await h.advance(5000);
      expect(statusOf(a).braked).toEqual([]);
    });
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
  const grantOne = (cores: number | undefined, attempt = 1) => {
    const h = harness({
      policy: fakePolicy((i) => ({
        admit: i.waiting[0]?.id ?? null,
        ...(cores === undefined ? {} : { cores })
      }))
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0, { attempt });
    return { message: a.grants()[0], record: h.records('grant')[0] };
  };

  it("carries the decision's cores in the grant message and the log record", () => {
    const { message, record } = grantOne(5);
    expect(message?.cores).toBe(5);
    expect(record?.cores).toBe(5);
  });

  it.each([
    ['the decision has none', undefined, 1],
    ['the grant is a rerun', 5, 2]
  ])('leaves cores out when %s', (_name, cores, attempt) => {
    const { message, record } = grantOne(cores, attempt);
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
