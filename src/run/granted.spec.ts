import { describe, expect, it } from 'vitest';
import { SchedulerCancelled, type RequestSpec } from '../scheduler/contract/index.js';
import {
  fakeSession,
  type FakeSession,
  type FakeSessionOptions
} from '../scheduler/contract/fakes.js';
import { withGrant, type GrantedDeps } from './granted.js';

const UNIT = {
  key: { repo: 'o/r', label: 'afterMerge', variant: '' },
  cwd: '/r',
  command: 'x',
  holds: []
};
const GRANT_ENV = { CHREODE_GRANT: 'g', CHREODE_TELEMETRY: '/t/1' };

function harness(failOn?: string, sessionOpts: FakeSessionOptions = {}) {
  const ran: { command: string; env: NodeJS.ProcessEnv }[] = [];
  /** The arguments after `onSpawn` that each `runShell` call was given. */
  const rest: unknown[][] = [];
  const requests: Pick<RequestSpec, 'origin' | 'units'>[] = [];
  /** The acquire takes 30 ms of this clock and each command 40 ms. */
  const clock = { t: 0 };
  const session: FakeSession = fakeSession({ env: GRANT_ENV, ...sessionOpts });
  const acquire = session.acquire.bind(session);
  session.acquire = async (...args) => {
    clock.t += 30;
    return acquire(...args);
  };
  const deps: GrantedDeps = {
    openSession: async (request) => {
      requests.push(request);
      return session;
    },
    runShell: async (command, env, onSpawn, ...more) => {
      ran.push({ command, env });
      rest.push(more);
      onSpawn(ran.length);
      clock.t += 40;
      if (command === failOn) throw new Error('exit 1');
    },
    now: () => clock.t
  };
  return { deps, ran, rest, requests, session, clock };
}

describe('withGrant', () => {
  it('runs the body under one grant and releases it as passed', async () => {
    const h = harness();
    const result = await withGrant(
      { origin: 'signoff', unit: UNIT },
      { BASE: '1' },
      async (run) => {
        await run('a');
        return 'done';
      },
      h.deps
    );
    expect(result).toEqual({ kind: 'resolved', value: 'done' });
    expect(h.requests).toEqual([{ origin: 'signoff', units: [UNIT] }]);
    expect(h.session.acquired.map((a) => a.unitIndex)).toEqual([0]);
    expect(h.ran).toEqual([{ command: 'a', env: { BASE: '1', ...GRANT_ENV } }]);
    expect(h.session.started).toEqual([{ grantId: 'g1', rootPid: 1, pgid: 1 }]);
    // 40 ms in the command; the 30 ms spent waiting for the grant is not in it
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'passed', exitCode: 0, durationMs: 40 } }
    ]);
    expect(h.session.closed).toBe(true);
  });

  it('does not pass on an allowance from before a grant that has none', async () => {
    const h = harness();
    await withGrant(
      { origin: 'signoff', unit: UNIT },
      { CHREODE_CORES: '12' },
      (run) => run('a'),
      h.deps
    );
    expect(h.ran[0]?.env).toEqual(GRANT_ENV);
  });

  it('holds the one grant across several commands', async () => {
    const h = harness();
    const result = await withGrant(
      { origin: 'burn-in', unit: UNIT },
      {},
      async (run) => {
        await run('a');
        await run('b');
      },
      h.deps
    );
    expect(result).toEqual({ kind: 'resolved', value: undefined });
    expect(h.ran.map((r) => r.command)).toEqual(['a', 'b']);
    expect(h.session.acquired).toHaveLength(1);
    expect(h.session.started).toEqual([
      { grantId: 'g1', rootPid: 1, pgid: 1 },
      { grantId: 'g1', rootPid: 2, pgid: 2 }
    ]);
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'passed', exitCode: 0, durationMs: 80 } }
    ]);
    expect(h.session.closed).toBe(true);
  });

  it('a rejecting body releases the grant as failed and reports the error', async () => {
    const h = harness('a');
    const result = await withGrant(
      { origin: 'signoff', unit: UNIT },
      {},
      (run) => run('a'),
      h.deps
    );
    expect(result).toEqual({ kind: 'rejected', error: new Error('exit 1') });
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 40 } }
    ]);
    expect(h.session.closed).toBe(true);
  });

  it('a command that fails after another passed releases once, as failed', async () => {
    const h = harness('b');
    const result = await withGrant(
      { origin: 'burn-in', unit: UNIT },
      {},
      async (run) => {
        await run('a');
        await run('b');
        await run('c');
      },
      h.deps
    );
    expect(result.kind).toBe('rejected');
    expect(h.ran.map((r) => r.command)).toEqual(['a', 'b']);
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 80 } }
    ]);
    expect(h.session.closed).toBe(true);
  });

  it('a failed command the body caught still releases the grant as failed', async () => {
    const h = harness('a');
    const result = await withGrant(
      { origin: 'burn-in', unit: UNIT },
      {},
      async (run) => {
        try {
          await run('a');
          return 0;
        } catch {
          return 1;
        }
      },
      h.deps
    );
    expect(result).toEqual({ kind: 'resolved', value: 1 });
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 40 } }
    ]);
  });

  describe("the command's process group follows the session's mode", () => {
    const twice = async (mode: FakeSessionOptions['mode']) => {
      const h = harness(undefined, { mode });
      await withGrant(
        { origin: 'burn-in', unit: UNIT },
        {},
        async (run) => {
          await run('a');
          await run('b');
        },
        h.deps
      );
      return h;
    };

    it("inherited: stays in the caller's group, and started gets a null group", async () => {
      const h = await twice('inherited');
      expect(h.rest).toEqual([
        [undefined, false],
        [undefined, false]
      ]);
      expect(h.session.started).toEqual([
        { grantId: 'g1', rootPid: 1, pgid: null },
        { grantId: 'g1', rootPid: 2, pgid: null }
      ]);
    });

    it('scheduled: its own group, and started gets the pid as the group', async () => {
      const h = await twice('scheduled');
      expect(h.rest).toEqual([
        [undefined, true],
        [undefined, true]
      ]);
      expect(h.session.started).toEqual([
        { grantId: 'g1', rootPid: 1, pgid: 1 },
        { grantId: 'g1', rootPid: 2, pgid: 2 }
      ]);
    });

    it('serial-fallback: its own group, and started gets the pid as the group', async () => {
      const h = await twice('serial-fallback');
      expect(h.rest).toEqual([
        [undefined, true],
        [undefined, true]
      ]);
      expect(h.session.started).toEqual([
        { grantId: 'g1', rootPid: 1, pgid: 1 },
        { grantId: 'g1', rootPid: 2, pgid: 2 }
      ]);
    });
  });

  it('a rejected acquire runs nothing, closes the session and reports the error', async () => {
    const error = new SchedulerCancelled('cancelled');
    const h = harness(undefined, { rejectAcquire: { at: 0, error } });
    let called = false;
    const result = await withGrant(
      { origin: 'signoff', unit: UNIT },
      {},
      async () => {
        called = true;
      },
      h.deps
    );
    expect(result).toEqual({ kind: 'refused', error });
    expect(called).toBe(false);
    expect(h.ran).toEqual([]);
    expect(h.session.released).toEqual([]);
    expect(h.session.closed).toBe(true);
  });
});
