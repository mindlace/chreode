import { fakePolicy } from '../contract/fakes.js';
import { PROTOCOL } from '../contract/index.js';
import { describe, expect, it } from 'vitest';
import { harness } from './testing.js';

const PENDING = Symbol('pending');

/** Resolves to the promise's value, or PENDING when it has not settled yet. */
async function peek<T>(p: Promise<T>): Promise<T | typeof PENDING> {
  return Promise.race([p, Promise.resolve(PENDING as typeof PENDING)]);
}

describe('idleSince', () => {
  it('is idle from creation, busy with a connection, and idle again from when the last one goes', async () => {
    const h = harness();
    expect(h.core.idleSince()).toBe(1_000_000);
    const a = h.client();
    expect(h.core.idleSince()).toBeNull();
    await h.advance(4000);
    a.drop();
    expect(h.core.idleSince()).toBe(1_004_000);
  });

  it('is not idle while a holder-pid grant outlives its connection', async () => {
    const h = harness();
    h.alive.add(777);
    const a = h.client();
    a.hello();
    const r = a.enqueue();
    a.want(r, 0, { holderPid: 777 });
    expect(a.grants()).toHaveLength(1);
    a.drop();
    expect(h.core.idleSince()).toBeNull();
    await h.advance(2000);
    expect(h.core.idleSince()).toBeNull();
    h.alive.delete(777);
    await h.advance(2000);
    expect(h.core.idleSince()).toBe(1_004_000);
  });

  it('is not idle while a request is present', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    a.enqueue();
    expect(h.core.idleSince()).toBeNull();
  });
});

describe('retire', () => {
  it('makes the core refuse hello and keep serving the work it has', () => {
    let calls = 0;
    const h = harness({
      policy: fakePolicy((i) => {
        if (i.waiting.length > 0) calls += 1;
        return { admit: calls >= 2 ? (i.waiting[0]?.id ?? null) : null };
      })
    });
    const a = h.client();
    a.hello();
    const r = a.enqueue();
    a.want(r, 0);
    expect(a.grants()).toHaveLength(0);
    h.core.retire();
    const b = h.client();
    b.hello();
    expect(b.sent).toEqual([{ type: 'retiring' }]);
    expect(b.closed).toBe(true);
    // The new connection is a change, so the policy is asked a second time.
    expect(a.grants()).toHaveLength(1);
    const grantId = a.grants()[0]?.grantId as string;
    a.take();
    a.send({
      type: 'release',
      grantId,
      outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
    });
    expect(a.sent).toEqual([{ type: 'released', grantId, coRan: false }]);
  });

  it('a retiring core with no request and no grant stops at once', async () => {
    const h = harness();
    const a = h.client();
    a.send({ type: 'hello', protocol: PROTOCOL + 1, chreodeVersion: '9', pid: 1 });
    expect(a.sent).toEqual([{ type: 'retiring' }]);
    await expect(h.core.stopped).resolves.toBe('retired');
    expect(h.records('scheduler-stop')).toEqual([
      { v: 1, at: 1_000_000, type: 'scheduler-stop', reason: 'retired' }
    ]);
  });

  it('retires on a higher-protocol hello whose other fields it does not know', async () => {
    const h = harness();
    const a = h.client();
    a.send({ type: 'hello', protocol: PROTOCOL + 1, extra: { future: true }, chreodeVersion: 7 });
    expect(a.sent).toEqual([{ type: 'retiring' }]);
    expect(a.closed).toBe(true);
    await expect(h.core.stopped).resolves.toBe('retired');
  });

  it("a retiring core with a request stops when that request's connection closes", async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const r = a.enqueue();
    a.want(r, 0);
    const grantId = a.grants()[0]?.grantId as string;
    h.core.retire();
    a.send({
      type: 'release',
      grantId,
      outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
    });
    await h.advance(10_000);
    expect(await peek(h.core.stopped)).toBe(PENDING);
    a.drop();
    await expect(h.core.stopped).resolves.toBe('retired');
  });

  it('a connection with no request does not hold a retiring core', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    h.core.retire();
    await expect(h.core.stopped).resolves.toBe('retired');
    expect(a.closed).toBe(true);
  });

  it('a retiring core waits for a holder-pid grant', async () => {
    const h = harness();
    h.alive.add(777);
    const a = h.client();
    a.hello();
    const r = a.enqueue();
    a.want(r, 0, { holderPid: 777 });
    a.drop();
    h.core.retire();
    await h.advance(2000);
    expect(await peek(h.core.stopped)).toBe(PENDING);
    h.alive.delete(777);
    await h.advance(2000);
    await expect(h.core.stopped).resolves.toBe('retired');
    expect(h.records('release')).toHaveLength(1);
  });
});

describe('stop', () => {
  it('stops once: logs scheduler-stop, closes every connection, and goes quiet', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    await h.core.stop('signal');
    await h.core.stop('idle');
    await expect(h.core.stopped).resolves.toBe('signal');
    expect(h.records('scheduler-stop')).toEqual([
      { v: 1, at: 1_000_000, type: 'scheduler-stop', reason: 'signal' }
    ]);
    expect([a.closed, b.closed]).toEqual([true, true]);
    expect(h.records('release')).toEqual([]);
    const before = h.log.records.length;
    await h.advance(10_000);
    expect(h.log.records).toHaveLength(before);
  });

  it('ignores messages after stop, and a later closed() is harmless', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const r = a.enqueue();
    a.want(r, 0);
    a.take();
    await h.core.stop('signal');
    const before = h.log.records.length;
    a.send({ type: 'status' });
    expect(a.sent).toEqual([]);
    a.drop();
    expect(h.log.records).toHaveLength(before);
    expect(h.records('cancel')).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('leaves no timer behind: a pending recheck and tick never fire', async () => {
    const h = harness({ policy: fakePolicy(() => ({ admit: null })) });
    const a = h.client();
    a.hello();
    const r = a.enqueue();
    a.want(r, 0);
    await h.core.stop('signal');
    const before = h.log.records.length;
    await h.advance(60_000);
    expect(h.log.records).toHaveLength(before);
    expect(h.errors).toEqual([]);
  });

  it('waits for a tick in flight, and logs no sample after stop', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      probe: {
        machine: async () => {
          await gate;
          return {
            at: 0,
            loadAvg1: 0,
            pressureLevel: 1,
            swapUsedBytes: null,
            swapOutPages: null,
            compressorBytes: null,
            freeBytes: 1,
            kernelCpuMs: null,
            kernelCores: null
          };
        },
        trees: async () => []
      }
    });
    const a = h.client();
    a.hello();
    const r = a.enqueue();
    a.want(r, 0);
    const tick = h.core.tick();
    const stopping = h.core.stop('signal');
    expect(await peek(stopping)).toBe(PENDING);
    release();
    await stopping;
    await tick;
    expect(h.records('sample')).toEqual([]);
    expect(h.records('scheduler-stop')).toHaveLength(1);
    expect(h.log.records.at(-1)?.type).toBe('scheduler-stop');
  });

  it('never rejects: a failing log and a failing close are reported', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    h.log.append = () => {
      throw new Error('disk full');
    };
    await expect(h.core.stop('idle')).resolves.toBeUndefined();
    await expect(h.core.stopped).resolves.toBe('idle');
    expect(h.errors.join('\n')).toContain('disk full');
    expect(a.closed).toBe(true);
  });
});
