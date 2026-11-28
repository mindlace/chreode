import { describe, expect, it } from 'vitest';
import { fakeExec } from '../../test/support/fake-exec.js';
import type { ResolvedBurnIn } from '../config/types.js';
import { SchedulerCancelled, type RequestSpec } from '../scheduler/contract/index.js';
import { fakeSession, type FakeSessionOptions } from '../scheduler/contract/fakes.js';
import { runBurnIn, type BurnInDeps } from './run.js';

const DIFF = 'git diff --name-only --no-renames --diff-filter=d -z b..h';

const CONFIG: ResolvedBurnIn = {
  repeats: 2,
  maxFiles: 12,
  runners: [
    {
      name: 'unit',
      match: 'src/**/*.spec.ts',
      command: (files, n) => Array.from({ length: n }, (_, i) => `vitest#${i} ${files.join(' ')}`)
    }
  ]
};

function harness(diff: string, failOn?: string, sessionOpts: FakeSessionOptions = {}) {
  const out: string[] = [];
  const ran: string[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  /** The arguments after `onSpawn` that each `runShell` call was given. */
  const rest: unknown[][] = [];
  const requests: Pick<RequestSpec, 'origin' | 'units'>[] = [];
  /** The acquire takes 30 ms of this clock and each command 40 ms. */
  const clock = { t: 0 };
  const session = fakeSession({
    env: { CHREODE_GRANT: 'g', CHREODE_TELEMETRY: '/t/1' },
    ...sessionOpts
  });
  const acquire = session.acquire.bind(session);
  session.acquire = async (...args) => {
    clock.t += 30;
    return acquire(...args);
  };
  const deps: Partial<BurnInDeps> = {
    exec: fakeExec({ [DIFF]: diff }).exec,
    runShell: async (command, env, onSpawn, ...more) => {
      ran.push(command);
      rest.push(more);
      envs.push(env);
      onSpawn(ran.length);
      clock.t += 40;
      if (command === failOn) throw new Error('exit 1');
    },
    openSession: async (request) => {
      requests.push(request);
      return session;
    },
    repo: () => 'o/r',
    cwd: () => '/r',
    now: () => clock.t,
    mtime: () => 1,
    log: (m: string) => void out.push(m)
  };
  return { deps, out, ran, envs, rest, requests, session };
}

const range = { base: 'b', head: 'h' };

describe('runBurnIn', () => {
  it('runs every command for the changed test files, in order', async () => {
    const h = harness('src/a.spec.ts\0src/a.ts\0');
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(0);
    expect(h.ran).toEqual(['vitest#0 src/a.spec.ts', 'vitest#1 src/a.spec.ts']);
    expect(h.out.join('\n')).toContain('every changed test file survived');
  });

  it('has nothing to do when no changed file is a test', async () => {
    const h = harness('src/a.ts\0');
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(0);
    expect(h.ran).toEqual([]);
    expect(h.out.join('\n')).toContain('nothing to burn in');
  });

  it('stops at the first failure, naming the files and the command', async () => {
    const h = harness('src/a.spec.ts\0', 'vitest#0 src/a.spec.ts');
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(1);
    expect(h.ran).toEqual(['vitest#0 src/a.spec.ts']);
    const out = h.out.join('\n');
    expect(out).toContain('burn-in FAILED (unit): src/a.spec.ts');
    expect(out).toContain('command: vitest#0 src/a.spec.ts');
  });

  it('lists files over the cap as not burned in', async () => {
    const h = harness('src/a.spec.ts\0src/b.spec.ts\0');
    expect(await runBurnIn({ ...CONFIG, maxFiles: 1 }, range, h.deps)).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('NOT burned in');
    expect(out).toContain('  src/b.spec.ts');
    expect(h.ran).toEqual(['vitest#0 src/a.spec.ts', 'vitest#1 src/a.spec.ts']);
  });

  it.each([
    {
      name: 'no changed test file',
      h: harness('src/a.ts\0'),
      config: CONFIG,
      code: 0
    },
    { name: 'no burnIn block', h: harness(''), config: null, code: 1 },
    {
      name: 'an empty runner command',
      h: harness('src/a.spec.ts\0'),
      config: { ...CONFIG, runners: [{ ...CONFIG.runners[0]!, command: () => '' }] },
      code: 1
    }
  ])('opens no session: $name', async ({ h, config, code }) => {
    expect(await runBurnIn(config, range, h.deps)).toBe(code);
    expect(h.requests).toEqual([]);
    expect(h.ran).toEqual([]);
  });

  it('exits 1 without a burnIn config', async () => {
    const h = harness('');
    expect(await runBurnIn(null, range, h.deps)).toBe(1);
    expect(h.out.join('\n')).toContain('no burnIn block');
  });

  it('exits 1 when a runner builds an empty command', async () => {
    const h = harness('src/a.spec.ts\0');
    const bad = { ...CONFIG, runners: [{ ...CONFIG.runners[0]!, command: () => '' }] };
    expect(await runBurnIn(bad, range, h.deps)).toBe(1);
    expect(h.ran).toEqual([]);
  });

  it('holds one grant, in one session, around all the commands', async () => {
    const h = harness('src/a.spec.ts\0src/a.ts\0');
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(0);
    expect(h.requests).toEqual([
      {
        origin: 'burn-in',
        units: [
          {
            key: { repo: 'o/r', label: 'burn-in', variant: '' },
            cwd: '/r',
            command: 'vitest#0 src/a.spec.ts && vitest#1 src/a.spec.ts',
            holds: []
          }
        ]
      }
    ]);
    expect(h.session.acquired.map((a) => a.unitIndex)).toEqual([0]);
    expect(h.session.started).toEqual([
      { grantId: 'g1', rootPid: 1, pgid: 1 },
      { grantId: 'g1', rootPid: 2, pgid: 2 }
    ]);
    expect(h.envs.map((e) => e.CHREODE_GRANT)).toEqual(['g', 'g']);
    expect(h.envs.map((e) => e.CHREODE_TELEMETRY)).toEqual(['/t/1', '/t/1']);
    // two commands of 40 ms; the 30 ms spent waiting for the grant is not in it
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'passed', exitCode: 0, durationMs: 80 } }
    ]);
    expect(h.session.closed).toBe(true);
  });

  it("as a signoff step (inherited): each command stays in burn-in's group, started gets a null group", async () => {
    const h = harness('src/a.spec.ts\0', undefined, { mode: 'inherited' });
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(0);
    expect(h.rest).toEqual([
      [undefined, false],
      [undefined, false]
    ]);
    expect(h.session.started).toEqual([
      { grantId: 'g1', rootPid: 1, pgid: null },
      { grantId: 'g1', rootPid: 2, pgid: null }
    ]);
  });

  it('by itself (scheduled): each command has its own group, started gets the pid as the group', async () => {
    const h = harness('src/a.spec.ts\0', undefined, { mode: 'scheduled' });
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(0);
    expect(h.rest).toEqual([
      [undefined, true],
      [undefined, true]
    ]);
    expect(h.session.started).toEqual([
      { grantId: 'g1', rootPid: 1, pgid: 1 },
      { grantId: 'g1', rootPid: 2, pgid: 2 }
    ]);
  });

  it('releases the grant as failed and closes the session when a command fails', async () => {
    const h = harness('src/a.spec.ts\0', 'vitest#0 src/a.spec.ts');
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(1);
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 40 } }
    ]);
    expect(h.session.closed).toBe(true);
  });

  it('runs no command when the acquire is rejected, and closes the session', async () => {
    const h = harness('src/a.spec.ts\0', undefined, {
      rejectAcquire: { at: 0, error: new SchedulerCancelled('cancelled') }
    });
    expect(await runBurnIn(CONFIG, range, h.deps)).toBe(1);
    expect(h.ran).toEqual([]);
    expect(h.out).toContain('[chreode] burn-in: cancelled');
    expect(h.session.released).toEqual([]);
    expect(h.session.closed).toBe(true);
  });

  it('releases once and starts nothing more when a later command fails', async () => {
    const three = { ...CONFIG, repeats: 3 };
    const h = harness('src/a.spec.ts\0', 'vitest#1 src/a.spec.ts');
    expect(await runBurnIn(three, range, h.deps)).toBe(1);
    expect(h.ran).toEqual(['vitest#0 src/a.spec.ts', 'vitest#1 src/a.spec.ts']);
    expect(h.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 80 } }
    ]);
    expect(h.session.closed).toBe(true);
  });
});
