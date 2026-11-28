import { describe, expect, it } from 'vitest';
import type { MachineLock } from '../../lock/machine-lock.js';
import type { UnitOutcome } from '../contract/index.js';
import { openSession } from './index.js';

const REQUEST = { origin: 'check' as const, units: [] };
const PASSED: UnitOutcome = { state: 'passed', exitCode: 0, durationMs: 1 };

function harness(env: NodeJS.ProcessEnv, failWith?: Error) {
  const events: string[] = [];
  const paths: string[] = [];
  const logs: string[] = [];
  const waits: (string | null)[] = [];
  const lock = (path: string): MachineLock => {
    paths.push(path);
    return {
      acquire: async () => {
        if (failWith) throw failWith;
        events.push('acquire');
        return async () => void events.push('release');
      }
    };
  };
  const deps = {
    env,
    lock,
    log: (m: string) => void logs.push(m),
    onWait: (text: string | null) => void waits.push(text),
    maxWaitMs: 1
  };
  return { events, paths, logs, waits, deps };
}

describe('openSession (serial stand-in)', () => {
  it('asks for the lock at leaderLock, takes it once, and releases it on close', async () => {
    const h = harness({ CHREODE_SCHEDULER_DIR: '/s' });
    const session = await openSession(REQUEST, h.deps);
    expect(session.mode).toBe('serial-fallback');
    expect(h.events).toEqual([]);

    const first = await session.acquire(0);
    const second = await session.acquire(1, { attempt: 2, exclusive: true, maxWaitMs: 1 });
    expect(h.paths).toEqual(['/s/leader.lock']);
    expect(h.events).toEqual(['acquire']);

    first.started(123, 123);
    expect(await first.release(PASSED)).toEqual({ coRan: false });
    expect(await second.release(PASSED)).toEqual({ coRan: false });
    expect(h.events).toEqual(['acquire']);

    await session.close();
    expect(h.events).toEqual(['acquire', 'release']);
    await session.close();
    expect(h.events).toEqual(['acquire', 'release']);
  });

  it('takes the lock again on an acquire after close, and the next close releases it', async () => {
    const h = harness({ CHREODE_SCHEDULER_DIR: '/s' });
    const session = await openSession(REQUEST, h.deps);
    await session.acquire(0);
    await session.close();
    expect(h.events).toEqual(['acquire', 'release']);

    await session.acquire(1);
    await session.acquire(2);
    expect(h.events).toEqual(['acquire', 'release', 'acquire']);
    expect(h.paths).toEqual(['/s/leader.lock', '/s/leader.lock']);

    await session.close();
    expect(h.events).toEqual(['acquire', 'release', 'acquire', 'release']);
    await session.close();
    expect(h.events).toEqual(['acquire', 'release', 'acquire', 'release']);
  });

  it('gives serial grants the id serial and CHREODE_GRANT=serial', async () => {
    const session = await openSession(REQUEST, harness({}).deps);
    const grants = [await session.acquire(0), await session.acquire(1)];
    expect(grants.map((g) => [g.id, g.env])).toEqual([
      ['serial', { CHREODE_GRANT: 'serial' }],
      ['serial', { CHREODE_GRANT: 'serial' }]
    ]);
  });

  it('releases nothing when closed before any acquire', async () => {
    const h = harness({});
    await (await openSession(REQUEST, h.deps)).close();
    expect(h.events).toEqual([]);
  });

  it('is serial whatever schedulerEnabled says, and logs and reports nothing of its own', async () => {
    for (const env of [
      { CHREODE_SCHEDULER_DIR: '/s' },
      { CHREODE_NO_SCHEDULER: '1' },
      { CHREODE_GRANT: '' }
    ]) {
      const h = harness(env);
      const session = await openSession(REQUEST, h.deps);
      await session.acquire(0);
      await session.close();
      expect([session.mode, h.logs, h.waits]).toEqual(['serial-fallback', [], []]);
    }
  });

  it('is inherited when CHREODE_GRANT is set: no lock, the grant id from it, an empty environment', async () => {
    const h = harness({ CHREODE_GRANT: 'g7' });
    const session = await openSession(REQUEST, h.deps);
    expect(session.mode).toBe('inherited');
    const grant = await session.acquire(0);
    expect([grant.id, grant.env]).toEqual(['g7', {}]);
    grant.started(123, null);
    expect(await grant.release(PASSED)).toEqual({ coRan: false });
    await session.close();
    expect([h.paths, h.events]).toEqual([[], []]);
  });

  it("rejects an acquire with the lock's own error, and close then releases nothing", async () => {
    const error = new Error('timed out waiting for the signoff lock');
    const h = harness({}, error);
    const session = await openSession(REQUEST, h.deps);
    await expect(session.acquire(0)).rejects.toBe(error);
    await session.close();
    expect(h.events).toEqual([]);
  });
});
