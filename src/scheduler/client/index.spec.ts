import { describe, expect, it } from 'vitest';
import type { MachineLock } from '../../lock/machine-lock.js';
import type { UnitOutcome, UnitSpec } from '../contract/index.js';
import { SchedulerCancelled, type Session } from '../contract/session.js';
import {
  fakeScheduler,
  flush,
  manualClock,
  testDeps,
  WELCOME,
  type FakeScheduler
} from './fake-scheduler.js';
import { openSession, queryStatus } from './index.js';

const REQUEST = { origin: 'check' as const, units: [] };
const PASSED: UnitOutcome = { state: 'passed', exitCode: 0, durationMs: 1 };

/** An environment under which the scheduler is disabled, so no socket is ever tried. */
const DISABLED = { CHREODE_NO_SCHEDULER: '1' };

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

describe('openSession (serial and inherited sessions)', () => {
  it('asks for the lock at leaderLock, takes it once, and releases it on close', async () => {
    const h = harness({ CHREODE_SCHEDULER_DIR: '/s', ...DISABLED });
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

  it('gives serial grants the id serial and CHREODE_GRANT=serial', async () => {
    const session = await openSession(REQUEST, harness(DISABLED).deps);
    const grants = [await session.acquire(0), await session.acquire(1)];
    const env = { CHREODE_GRANT: 'serial', CHREODE_CORES: expect.stringMatching(/^[1-9]\d*$/) };
    expect(grants.map((g) => [g.id, g.env])).toEqual([
      ['serial', env],
      ['serial', env]
    ]);
  });

  it('releases nothing when closed before any acquire', async () => {
    const h = harness(DISABLED);
    await (await openSession(REQUEST, h.deps)).close();
    expect(h.events).toEqual([]);
  });

  it('is serial when the scheduler is disabled, and logs and reports nothing of its own', async () => {
    for (const env of [
      { CHREODE_SCHEDULER_DIR: '/s', ...DISABLED },
      DISABLED,
      { CHREODE_GRANT: '', ...DISABLED }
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
    const h = harness(DISABLED, error);
    const session = await openSession(REQUEST, h.deps);
    await expect(session.acquire(0)).rejects.toBe(error);
    await session.close();
    expect(h.events).toEqual([]);
  });
});

function unit(label: string): UnitSpec {
  return {
    key: { repo: 'acme/app', label, variant: '' },
    cwd: '/work/app',
    command: `npm run ${label}`
  };
}

const request = { origin: 'signoff' as const, units: [unit('unit'), unit('e2e')] };

function setup(over: Parameters<typeof testDeps>[2] = {}) {
  const sched = fakeScheduler();
  const clock = manualClock();
  return { sched, clock, deps: testDeps(sched, clock, over) };
}

describe('openSession', () => {
  it('returns an inherited session when CHREODE_GRANT is set', async () => {
    const { sched, deps } = setup({
      env: { CHREODE_SCHEDULER_DIR: '/tmp/s', CHREODE_GRANT: 'g7' }
    });
    const session = await openSession(request, deps);
    expect(session.mode).toBe('inherited');
    expect(sched.connectCalls).toEqual([]);
  });

  it('does not treat an empty CHREODE_GRANT as a grant', async () => {
    const { sched, deps } = setup({ env: { CHREODE_SCHEDULER_DIR: '/tmp/s', CHREODE_GRANT: '' } });
    const session = await openSession(request, deps);
    expect(session.mode).toBe('scheduled');
    expect(sched.connectCalls).toEqual(['/tmp/s/sock']);
  });

  it('goes serial without a word when the scheduler is disabled', async () => {
    const { sched, deps } = setup({
      env: { CHREODE_SCHEDULER_DIR: '/tmp/s', CHREODE_NO_SCHEDULER: '1' }
    });
    const session = await openSession(request, deps);
    expect(session.mode).toBe('serial-fallback');
    expect([sched.connectCalls, deps.spawned, deps.logs]).toEqual([[], [], []]);
  });

  it('enqueues under a new id and returns a scheduled session', async () => {
    const { sched, deps } = setup();
    const session = await openSession(request, deps);
    expect(session.mode).toBe('scheduled');
    expect(sched.last().received[0]).toEqual({
      type: 'hello',
      protocol: 1,
      chreodeVersion: '9.9.9',
      pid: 100,
      knows: ['no-cores']
    });
    expect(sched.last().received[1]).toEqual({
      type: 'enqueue',
      request: {
        requestId: 'r1',
        origin: 'signoff',
        jobId: null,
        units: request.units.map((u) => ({ ...u, holds: [] })),
        worktree: '/work/app'
      }
    });
    expect(deps.logs).toEqual([]);
  });

  it('takes jobId from CHREODE_JOB', async () => {
    const jobIds: (string | null)[] = [];
    for (const job of ['j-9', '']) {
      const { sched, deps } = setup({ env: { CHREODE_SCHEDULER_DIR: '/tmp/s', CHREODE_JOB: job } });
      await openSession(request, deps);
      const enqueue = sched.last().received[1];
      if (enqueue.type !== 'enqueue') throw new Error(`expected enqueue, got ${enqueue.type}`);
      jobIds.push(enqueue.request.jobId);
    }
    expect(jobIds).toEqual(['j-9', null]);
  });

  it('falls back with one line when the scheduler does not start', async () => {
    const { sched, clock, deps } = setup();
    sched.listening = false;
    const opening = openSession(request, deps);
    await flush();
    await clock.advance(10_000);
    const session = await opening;
    expect(session.mode).toBe('serial-fallback');
    expect(deps.logs).toEqual([
      '[chreode] scheduler unavailable (it did not start within 10 s); running serially'
    ]);
  });

  it('falls back with one line when hello is not answered', async () => {
    const { sched, clock, deps } = setup();
    sched.respond = () => {};
    const opening = openSession(request, deps);
    await flush();
    await clock.advance(5_000);
    const session = await opening;
    expect(session.mode).toBe('serial-fallback');
    expect(deps.logs).toEqual([
      '[chreode] scheduler unavailable (it did not answer within 5 s); running serially'
    ]);
  });

  it('falls back when the scheduler is still retiring after maxWaitMs', async () => {
    const { sched, clock, deps } = setup({ maxWaitMs: 6_000 });
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send({ type: 'retiring' });
    };
    const opening = openSession(request, deps);
    await flush();
    await clock.advance(6_000);
    const session = await opening;
    expect(session.mode).toBe('serial-fallback');
    expect(deps.logs).toEqual([
      '[chreode] waiting for an older scheduler to finish its work',
      '[chreode] scheduler unavailable (it was still retiring after the wait limit); running serially'
    ]);
  });

  it('falls back when spawnScheduler throws, without rejecting', async () => {
    const { sched, deps } = setup({
      spawnScheduler: () => {
        throw new Error('EACCES');
      }
    });
    sched.listening = false;
    const session = await openSession(request, deps);
    expect(session.mode).toBe('serial-fallback');
    expect(deps.logs).toEqual([
      '[chreode] scheduler unavailable (it could not be started: EACCES); running serially'
    ]);
  });

  it('resolves even when the signal is already aborted; the first acquire rejects', async () => {
    const controller = new AbortController();
    controller.abort();
    const { sched, deps } = setup({ signal: controller.signal });
    const session = await openSession(request, deps);
    expect(session.mode).toBe('scheduled');
    await expect(session.acquire(0)).rejects.toBeInstanceOf(SchedulerCancelled);
    await session.close();
    expect([sched.connectCalls, sched.connections, deps.spawned]).toEqual([[], [], []]);
    expect([deps.logs, deps.locks]).toEqual([[], []]);
  });

  it('resolves at once for an already aborted signal even when the scheduler is retiring', async () => {
    const controller = new AbortController();
    controller.abort();
    const { sched, clock, deps } = setup({ signal: controller.signal });
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send({ type: 'retiring' });
    };
    let session: Session | null = null;
    void openSession(request, deps).then((opened) => (session = opened));
    await flush();
    expect(session).not.toBeNull();
    expect(clock.now()).toBe(0);
    expect((session as unknown as Session).mode).toBe('scheduled');
    await expect((session as unknown as Session).acquire(0)).rejects.toBeInstanceOf(
      SchedulerCancelled
    );
    expect([sched.connections, deps.spawned, deps.logs, deps.locks]).toEqual([[], [], [], []]);
  });

  it('gives real defaults for the fields a caller leaves out', async () => {
    const session = await openSession(request, { env: { CHREODE_GRANT: 'g' } });
    expect(session.mode).toBe('inherited');
  });
});

const grantForUnit0 = {
  type: 'grant',
  grantId: 'g1',
  requestId: 'r1',
  unitIndex: 0,
  attempt: 1,
  telemetryPath: '/tmp/s/telemetry/g1.jsonl'
} as const;

describe('a closed session', () => {
  const ENVS = {
    scheduled: { CHREODE_SCHEDULER_DIR: '/tmp/s' },
    'serial-fallback': { CHREODE_SCHEDULER_DIR: '/tmp/s', CHREODE_NO_SCHEDULER: '1' },
    inherited: { CHREODE_SCHEDULER_DIR: '/tmp/s', CHREODE_GRANT: 'g7' }
  } as const;

  it.each(['scheduled', 'serial-fallback', 'inherited'] as const)(
    'a closed %s session is finished: acquire rejects, takes no lock and sends nothing',
    async (mode) => {
      const { sched, deps } = setup({ env: { ...ENVS[mode] } });
      const session = await openSession(request, deps);
      expect(session.mode).toBe(mode);
      const acquiring = session.acquire(0);
      await flush();
      if (mode === 'scheduled') sched.last().send(grantForUnit0);
      const grant = await acquiring;
      if (mode === 'scheduled') {
        const releasing = grant.release(PASSED);
        sched.last().send({ type: 'released', grantId: 'g1', coRan: true });
        await releasing;
      }
      await session.close();
      const locks = JSON.stringify(deps.locks);
      const connections = sched.connections.length;
      const received = sched.connections.map((c) => c.received.length);
      await expect(session.acquire(1)).rejects.toBeInstanceOf(SchedulerCancelled);
      await flush();
      expect(JSON.stringify(deps.locks)).toBe(locks);
      expect(sched.connections).toHaveLength(connections);
      expect(sched.connections.map((c) => c.received.length)).toEqual(received);
      expect(deps.spawned).toEqual([]);
    }
  );
});

const RETIRING_LINE = '[chreode] waiting for an older scheduler to finish its work';

describe('opening while an older scheduler retires', () => {
  it('logs the retiring line once across several retiring answers', async () => {
    const { sched, clock, deps } = setup();
    let hellos = 0;
    sched.respond = (message, conn) => {
      if (message.type !== 'hello') return;
      hellos++;
      conn.send(hellos <= 2 ? { type: 'retiring' } : WELCOME);
    };
    const opening = openSession(request, deps);
    await flush();
    await clock.advance(4_000);
    const session = await opening;
    expect(session.mode).toBe('scheduled');
    expect(hellos).toBe(3);
    expect(deps.logs).toEqual([RETIRING_LINE]);
  });

  it('does not log the retiring line when the first answer is welcome', async () => {
    const { deps } = setup();
    const session = await openSession(request, deps);
    expect(session.mode).toBe('scheduled');
    expect(deps.logs).toEqual([]);
  });

  it('queryStatus logs nothing on a retiring answer', async () => {
    const { sched, deps } = setup();
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send({ type: 'retiring' });
    };
    expect(await queryStatus(deps)).toBeNull();
    expect(deps.logs).toEqual([]);
  });
});

describe('an abort while opening', () => {
  const cases = {
    'while connection attempts are retried': {
      arrange: (sched: FakeScheduler) => {
        sched.listening = false;
      },
      before: 250
    },
    'while hello is unanswered': {
      arrange: (sched: FakeScheduler) => {
        sched.respond = () => {};
      },
      before: 1_000
    },
    'during the retiring wait': {
      arrange: (sched: FakeScheduler) => {
        sched.respond = (message, conn) => {
          if (message.type === 'hello') conn.send({ type: 'retiring' });
        };
      },
      before: 500
    }
  } as const;

  it.each(Object.keys(cases) as (keyof typeof cases)[])(
    'stops opening when the signal aborts %s',
    async (name) => {
      const controller = new AbortController();
      const { sched, clock, deps } = setup({ signal: controller.signal });
      cases[name].arrange(sched);
      let session: Session | null = null;
      void openSession(request, deps).then((opened) => (session = opened));
      await flush();
      await clock.advance(cases[name].before);
      expect(session).toBeNull();
      const at = clock.now();
      const calls = sched.connectCalls.length;
      const spawned = deps.spawned.length;
      controller.abort();
      await flush();
      expect(session).not.toBeNull();
      const opened = session as unknown as Session;
      expect(clock.now()).toBe(at);
      expect(opened.mode).toBe('scheduled');
      expect(sched.connectCalls).toHaveLength(calls);
      expect(deps.spawned).toHaveLength(spawned);
      expect(sched.connections.every((c) => c.closedByClient)).toBe(true);
      expect(sched.connections.flatMap((c) => c.received).map((m) => m.type)).not.toContain(
        'enqueue'
      );
      expect(deps.logs.filter((l) => l.includes('scheduler unavailable'))).toEqual([]);
      expect(deps.locks).toEqual([]);
      await expect(opened.acquire(0)).rejects.toBeInstanceOf(SchedulerCancelled);
      await opened.close();
      await opened.close();
      await clock.advance(20_000);
      expect(sched.connectCalls).toHaveLength(calls);
      expect(deps.spawned).toHaveLength(spawned);
      expect(deps.locks).toEqual([]);
    }
  );
});
