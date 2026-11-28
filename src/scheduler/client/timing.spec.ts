import { describe, expect, it } from 'vitest';
import { aborted, TIMED_OUT, within } from './timing.js';

function inlineClock() {
  let t = 0;
  const slept: number[] = [];
  const resolvers: Array<() => void> = [];
  return {
    get t() {
      return t;
    },
    slept,
    clock: {
      now: () => t,
      sleep: (ms: number) => {
        slept.push(ms);
        t += ms;
        return Promise.resolve();
      }
    },
    gated: {
      now: () => t,
      sleep: (ms: number) => {
        slept.push(ms);
        t += ms;
        return new Promise<void>((resolve) => resolvers.push(resolve));
      }
    },
    resolvers
  };
}

describe('within', () => {
  it("gives the work's value when it settles first", async () => {
    const { clock } = inlineClock();
    expect(await within(Promise.resolve(42), 5_000, clock)).toBe(42);
  });

  it('passes a rejection through', async () => {
    const { clock } = inlineClock();
    await expect(within(Promise.reject(new Error('nope')), 5_000, clock)).rejects.toThrow('nope');
  });

  it('gives TIMED_OUT when now() reaches the limit', async () => {
    const c = inlineClock();
    expect(await within(new Promise(() => {}), 5_000, c.clock)).toBe(TIMED_OUT);
    expect(c.t).toBe(5_000);
    expect(Math.max(...c.slept)).toBeLessThanOrEqual(250);
  });

  it('starts no sleep after the work has settled', async () => {
    const c = inlineClock();
    let finish: (v: string) => void = () => {};
    const work = new Promise<string>((resolve) => (finish = resolve));
    const result = within(work, 5_000, c.gated);
    finish('done');
    expect(await result).toBe('done');
    c.resolvers.forEach((r) => r());
    await Promise.resolve();
    await Promise.resolve();
    expect(c.slept).toHaveLength(1);
  });
});

describe('aborted', () => {
  it('resolves at once for an aborted signal, later for a live one', async () => {
    const done = new AbortController();
    done.abort();
    await expect(aborted(done.signal)).resolves.toBeUndefined();

    const live = new AbortController();
    let resolved = false;
    const pending = aborted(live.signal).then(() => (resolved = true));
    await Promise.resolve();
    expect(resolved).toBe(false);
    live.abort();
    await pending;
    expect(resolved).toBe(true);
  });

  it('never resolves for null', async () => {
    let resolved = false;
    void aborted(null).then(() => (resolved = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);
  });
});
