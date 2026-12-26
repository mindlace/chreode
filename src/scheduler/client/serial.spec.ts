import { availableParallelism } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { Release } from '../../lock/machine-lock.js';
import type { UnitOutcome } from '../contract/protocol.js';
import { SchedulerCancelled } from '../contract/session.js';
import { fakeScheduler, flush, manualClock, testDeps } from './fake-scheduler.js';
import { inheritedSession, serialSession } from './serial.js';

const outcome: UnitOutcome = { state: 'passed', exitCode: 0, durationMs: 1 };

function setup(over: Parameters<typeof testDeps>[2] = {}) {
  const sched = fakeScheduler();
  const clock = manualClock();
  return { sched, clock, deps: testDeps(sched, clock, over) };
}

describe('serialSession', () => {
  it('takes the leader lock on the first acquire only', async () => {
    const { deps } = setup();
    const session = serialSession(deps);
    expect(session.mode).toBe('serial-fallback');
    const grant = await session.acquire(0);
    await session.acquire(1);
    expect(deps.locks).toEqual([{ path: '/tmp/s/leader.lock', acquired: 1, released: 0 }]);
    expect(grant.id).toBe('serial');
    expect(grant.env).toEqual({
      CHREODE_GRANT: 'serial',
      CHREODE_CORES: String(Math.max(1, Math.floor(0.8 * availableParallelism())))
    });
    grant.started(1, 1);
    expect(await grant.release(outcome)).toEqual({ coRan: false });
  });

  it('close releases the lock once, and twice is safe', async () => {
    const { deps } = setup();
    const session = serialSession(deps);
    await session.acquire(0);
    await session.close();
    await session.close();
    expect(deps.locks).toEqual([{ path: '/tmp/s/leader.lock', acquired: 1, released: 1 }]);
  });

  it('close before any acquire takes and releases nothing', async () => {
    const { deps } = setup();
    const session = serialSession(deps);
    await session.close();
    expect(deps.locks).toEqual([]);
  });

  it('rejects with SchedulerCancelled when the signal aborts while the lock is awaited', async () => {
    const controller = new AbortController();
    let resolveLock: (release: Release) => void = () => {};
    let lateReleases = 0;
    const { deps } = setup({
      signal: controller.signal,
      lock: () => ({
        acquire: () =>
          new Promise<Release>((resolve) => {
            resolveLock = resolve;
          })
      })
    });
    const acquiring = serialSession(deps).acquire(0);
    const outcomeOfAcquire = acquiring.then(
      () => 'resolved',
      (e: unknown) => e
    );
    controller.abort();
    await expect(acquiring).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(await outcomeOfAcquire).toBeInstanceOf(SchedulerCancelled);
    resolveLock(() => {
      lateReleases++;
      return Promise.resolve();
    });
    await flush();
    expect(lateReleases).toBe(1);
  });

  it('rejects the first acquire when the signal is already aborted, asking for no lock', async () => {
    const controller = new AbortController();
    controller.abort();
    const { deps } = setup({ signal: controller.signal });
    await expect(serialSession(deps).acquire(0)).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(deps.locks).toEqual([]);
  });

  it('rejects a pending acquire with SchedulerCancelled when closed, releasing the late lock once', async () => {
    let resolveLock: (release: Release) => void = () => {};
    let lateReleases = 0;
    const { deps } = setup({
      lock: () => ({
        acquire: () =>
          new Promise<Release>((resolve) => {
            resolveLock = resolve;
          })
      })
    });
    const session = serialSession(deps);
    const acquiring = session.acquire(0);
    const settled = acquiring.then(
      () => 'resolved',
      (e: unknown) => e
    );
    await session.close();
    await session.close();
    expect(await settled).toBeInstanceOf(SchedulerCancelled);
    resolveLock(() => {
      lateReleases++;
      return Promise.resolve();
    });
    await flush();
    expect(lateReleases).toBe(1);
  });

  it('a late lock whose release rejects leaves no unhandled rejection', async () => {
    let resolveLock: (release: Release) => void = () => {};
    const unhandled: unknown[] = [];
    const note = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const { deps } = setup({
      lock: () => ({
        acquire: () =>
          new Promise<Release>((resolve) => {
            resolveLock = resolve;
          })
      })
    });
    const session = serialSession(deps);
    const acquiring = session.acquire(0);
    const settled = acquiring.then(
      () => 'resolved',
      (e: unknown) => e
    );
    await session.close();
    expect(await settled).toBeInstanceOf(SchedulerCancelled);
    process.on('unhandledRejection', note);
    try {
      resolveLock(() => Promise.reject(new Error('unlink EACCES')));
      await flush();
      await flush();
    } finally {
      process.off('unhandledRejection', note);
    }
    expect(unhandled).toEqual([]);
  });

  it('rejects an acquire made after close, taking no lock', async () => {
    const { deps } = setup();
    const session = serialSession(deps);
    await session.close();
    await expect(session.acquire(0)).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(deps.locks).toEqual([]);
  });

  it('passes a lock failure through unchanged', async () => {
    const failure = new Error('lock is broken');
    const { deps } = setup({
      lock: () => ({ acquire: () => Promise.reject(failure) })
    });
    await expect(serialSession(deps).acquire(0)).rejects.toBe(failure);
  });
});

describe('inheritedSession', () => {
  it('resolves at once with an empty env and takes no lock', async () => {
    const { sched, deps } = setup({ env: { CHREODE_GRANT: 'g7' } });
    const session = inheritedSession(deps);
    const grant = await session.acquire(0);
    expect([session.mode, grant.id, grant.env]).toEqual(['inherited', 'g7', {}]);
    grant.started(1, 1);
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    await session.close();
    expect(sched.connectCalls).toEqual([]);
    expect(deps.locks).toEqual([]);
  });

  it('rejects the first acquire when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { deps } = setup({ env: { CHREODE_GRANT: 'g7' }, signal: controller.signal });
    await expect(inheritedSession(deps).acquire(0)).rejects.toBeInstanceOf(SchedulerCancelled);
  });

  it('inherited: an acquire after close rejects with SchedulerCancelled; close twice is safe', async () => {
    const { sched, deps } = setup({ env: { CHREODE_GRANT: 'g7' } });
    const session = inheritedSession(deps);
    await session.acquire(0);
    await session.close();
    await expect(session.close()).resolves.toBeUndefined();
    await expect(session.acquire(1)).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(session.mode).toBe('inherited');
    expect(sched.connectCalls).toEqual([]);
    expect(deps.locks).toEqual([]);
  });
});
