import { describe, expect, it } from 'vitest';
import { fakePolicy, keyOf } from '../contract/fakes.js';
import type { PolicyInput, SchedulerMessage, UnitEstimate, WaitReason } from '../contract/index.js';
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
      ['g2', 1000, ['g1'], false]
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
      policy: fakePolicy(() => {
        throw new Error('boom');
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
    const h = harness({ policy: fakePolicy(() => ({ admit: 'nope' })) });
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
    expect(seen[0]?.waiting[0]?.estimate).toEqual(estimate);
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
        calls += 1;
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
        calls += 1;
        return { admit: calls >= 2 ? (i.waiting[0]?.id ?? null) : null, recheckInMs: 700 };
      })
    });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(699);
    expect(a.grants()).toEqual([]);
    await h.advance(1);
    expect(a.grants()).toHaveLength(1);
  });

  it('does not call the policy for an empty queue', async () => {
    let calls = 0;
    const h = harness({
      policy: fakePolicy(() => {
        calls += 1;
        return {};
      })
    });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    expect(calls).toBe(1);
    a.send({ type: 'cancel', requestId: ra });
    await h.advance(20_000);
    expect(calls).toBe(1);
  });

  it('marks a grant made from an exclusive want as exclusive', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0, { exclusive: true });
    expect(h.records('grant').map((g) => g.exclusive)).toEqual([true]);
  });
});
