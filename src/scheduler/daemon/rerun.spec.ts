import { describe, expect, it } from 'vitest';
import { fakePolicy } from '../contract/fakes.js';
import { STALL_MS, type PolicyInput } from '../contract/index.js';
import { FIRST_TICK_MS } from './sampling.js';
import { harness } from './testing.js';

const T0 = 1_000_000;

describe('the rerun', () => {
  it('is a candidate like any other, and runs beside other work', () => {
    const seen: string[][] = [];
    const policy = fakePolicy((i) => {
      seen.push(i.waiting.map((w) => w.id));
      return { admit: i.waiting[0]?.id ?? null, cores: 5 };
    });
    const h = harness({ policy });
    const [a, b, c] = [h.client(), h.client(), h.client()];
    for (const x of [a, b, c]) x.hello();
    a.want(a.enqueue(), 0);
    const rb = b.enqueue();
    b.want(rb, 0, { attempt: 2 });
    expect(seen).toContainEqual([`${rb}:0:2`]);
    expect(b.grants()).toEqual([expect.objectContaining({ attempt: 2, cores: 5 })]);
    c.want(c.enqueue(), 0);
    expect(c.grants()).toHaveLength(1);
    expect(h.records('grant').map((g) => g.alongside.length)).toEqual([0, 1, 2]);
  });

  it('is not alone even when an older client asks for that', () => {
    const h = harness();
    const [a, b, c] = [h.client(), h.client(), h.client()];
    for (const x of [a, b, c]) x.hello();
    a.want(a.enqueue(), 0);
    b.want(b.enqueue(), 0, { attempt: 2, exclusive: true });
    c.want(c.enqueue(), 0);
    expect(b.grants()).toHaveLength(1);
    expect(c.grants()).toHaveLength(1);
    expect(h.records('grant').map((g) => g.exclusive)).toEqual([false, false, false]);
  });
});

describe('the stall rule', () => {
  it('forces the first candidate after STALL_MS on an empty machine', async () => {
    const h = harness({ policy: fakePolicy(() => ({ admit: null, recheckInMs: 500 })) });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    await h.advance(STALL_MS - 1000);
    expect(a.grants()).toEqual([]);
    await h.advance(1000);
    expect(a.grants().map((g) => g.grantId)).toEqual(['g1']);
    expect(h.records('forced')).toEqual([
      { v: 1, at: T0 + STALL_MS, type: 'forced', unitId: `${ra}:0:1`, rule: 'empty-machine' }
    ]);
  });

  it('does not count the time before ready towards the stall', async () => {
    const h = harness({
      ready: false,
      policy: fakePolicy(() => ({ admit: null, recheckInMs: 500 }))
    });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    await h.advance(STALL_MS);
    h.core.ready(h.history);
    expect(h.records('forced')).toEqual([]);
    await h.advance(STALL_MS - 1000);
    expect(h.records('forced')).toEqual([]);
    await h.advance(1000);
    expect(h.records('forced')).toHaveLength(1);
  });

  it('does not force while a grant is held', async () => {
    const h = harness({
      policy: fakePolicy((i: PolicyInput) =>
        i.running.length === 0
          ? { admit: i.waiting[0]?.id ?? null }
          : { admit: null, recheckInMs: 500 }
      )
    });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0);
    b.want(rb, 0);
    await h.advance(STALL_MS * 2);
    expect(b.grants()).toEqual([]);
    expect(h.records('forced')).toEqual([]);
  });

  it('restarts the stall clock when no candidate remains', async () => {
    const h = harness({ policy: fakePolicy(() => ({ admit: null, recheckInMs: 500 })) });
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
    await h.advance(1000);
    expect(h.records('forced')).toHaveLength(1);
  });

  it('restarts the stall clock after a grant', async () => {
    let allow = true;
    const h = harness({
      policy: fakePolicy((i: PolicyInput) =>
        allow ? { admit: i.waiting[0]?.id ?? null } : { admit: null, recheckInMs: 500 }
      )
    });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    const rb = a.enqueue();
    a.want(ra, 0);
    expect(a.grants()).toHaveLength(1);
    allow = false;
    // Every step until the release has a candidate, so only a grant can clear the note.
    a.want(rb, 0);
    await h.advance(STALL_MS - 1000);
    // The machine is first seen empty with the second want waiting at this release.
    a.send({
      type: 'release',
      grantId: 'g1',
      outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
    });
    expect(h.records('forced')).toEqual([]);
    await h.advance(STALL_MS - 1000);
    expect(h.records('forced')).toEqual([]);
    await h.advance(1000);
    expect(h.records('forced').map((f) => f.unitId)).toEqual([`${rb}:0:1`]);
  });

  describe('the recheck after a forced grant', () => {
    // After the first, ticks are 2000 ms apart; a 700 ms recheck mostly falls between them.
    function offTick(times: number[], after: number): number[] {
      return times.filter((t) => t > after && (t - T0 - FIRST_TICK_MS) % 2000 !== 0);
    }

    it('sets none when the forced grant leaves no want pending', async () => {
      const times: number[] = [];
      const h = harness({
        policy: fakePolicy(() => {
          times.push(h.now());
          return { admit: null, recheckInMs: 700 };
        })
      });
      const a = h.client();
      a.hello();
      a.want(a.enqueue(), 0);
      await h.advance(STALL_MS);
      await h.advance(700);
      expect(h.records('forced')).toHaveLength(1);
      const forcedAt = h.records('forced')[0]!.at;
      await h.advance(5000);
      expect(offTick(times, forcedAt)).toEqual([]);
    });

    it('sets one when another want is still pending', async () => {
      const times: number[] = [];
      const h = harness({
        policy: fakePolicy(() => {
          times.push(h.now());
          return { admit: null, recheckInMs: 700 };
        })
      });
      const a = h.client();
      a.hello();
      const b = h.client();
      b.hello();
      a.want(a.enqueue(), 0);
      b.want(b.enqueue(), 0);
      await h.advance(STALL_MS);
      await h.advance(700);
      const forcedAt = h.records('forced')[0]!.at;
      await h.advance(5000);
      expect(offTick(times, forcedAt).length).toBeGreaterThan(0);
    });
  });

  it('forces when the policy throws', async () => {
    const h = harness({
      policy: fakePolicy(() => {
        throw new Error('broken policy');
      })
    });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    await h.advance(FIRST_TICK_MS + STALL_MS);
    expect(a.grants().map((g) => g.requestId)).toEqual([ra]);
    expect(h.records('forced').map((f) => f.unitId)).toEqual([`${ra}:0:1`]);
    expect(h.errors.length).toBeGreaterThan(0);
  });

  it('forces an exclusive want as an exclusive grant', async () => {
    const h = harness({ policy: fakePolicy(() => ({ admit: null, recheckInMs: 500 })) });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0, { exclusive: true });
    await h.advance(STALL_MS);
    expect(h.records('grant')).toEqual([
      expect.objectContaining({ requestId: ra, exclusive: true })
    ]);
    expect(h.records('forced')).toHaveLength(1);
  });
});
