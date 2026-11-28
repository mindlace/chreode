import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MachineLock } from '../lock/machine-lock.js';
import type { PlannedStep } from '../signoff/plan.js';
import {
  StepFailure,
  runStep,
  runStepAttempt,
  runSteps,
  runWithTimeout,
  timeoutMessage,
  type RunOptions,
  type RunResult,
  type StepRunOptions
} from './step.js';

const quiet = { log: () => {}, error: () => {}, writeStderr: () => {} };
const step = (over: Partial<PlannedStep> = {}): PlannedStep => ({
  label: 'test',
  command: 'true',
  policeStderr: false,
  timeoutMs: 10_000,
  holds: [],
  ...over
});
const result = (over: Partial<RunResult>): RunResult => ({
  code: 0,
  timedOut: false,
  interrupted: false,
  ...over
});

describe('runWithTimeout', () => {
  it('reports the exit code', async () => {
    const r = await runWithTimeout('exit 3', 10_000, { signals: new EventEmitter() });
    expect(r).toMatchObject({ code: 3, timedOut: false, interrupted: false });
  });

  it('calls onSpawn once with the pid of the child', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'chreode-step-')), 'pid');
    const pids: number[] = [];
    await runWithTimeout(`echo $$ > ${pidFile}`, 10_000, {
      signals: new EventEmitter(),
      onSpawn: (pid) => void pids.push(pid)
    });
    expect(pids).toEqual([Number(readFileSync(pidFile, 'utf8'))]);
  });

  it('passes env to the command', async () => {
    const r = await runWithTimeout('test "$CHREODE_SIGNOFF" = 1', 10_000, {
      env: { ...process.env, CHREODE_SIGNOFF: '1' },
      signals: new EventEmitter()
    });
    expect(r.code).toBe(0);
  });

  it('SIGKILLs the whole process group on timeout, grandchildren included', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'chreode-step-')), 'pid');
    const started = Date.now();
    const r = await runWithTimeout(`sleep 30 & echo $! > ${pidFile}; wait`, 300, {
      signals: new EventEmitter()
    });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 200));
    expect(() => process.kill(grandchild, 0)).toThrow();
  });

  it('forwards SIGINT to the step group and stops listening afterwards', async () => {
    const signals = new EventEmitter();
    const pending = runWithTimeout('sleep 30', 60_000, { signals });
    setTimeout(() => signals.emit('SIGINT'), 200);
    const r = await pending;
    expect(r.interrupted).toBe(true);
    expect(r.code).not.toBe(0);
    expect(signals.listenerCount('SIGINT')).toBe(0);
  });

  it('kills a TERM-ignoring grandchild after an interrupt', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'chreode-step-')), 'pid');
    const signals = new EventEmitter();
    const pending = runWithTimeout(
      `sh -c 'trap "" TERM; sleep 30' & echo $! > ${pidFile}; wait`,
      60_000,
      { signals }
    );
    setTimeout(() => signals.emit('SIGINT'), 300);
    const r = await pending;
    expect(r.interrupted).toBe(true);
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 200));
    expect(() => process.kill(grandchild, 0)).toThrow();
  });

  it('a second signal escalates to SIGKILL promptly', async () => {
    const signals = new EventEmitter();
    const started = Date.now();
    const pending = runWithTimeout('trap "" TERM; sleep 30', 60_000, { signals });
    setTimeout(() => signals.emit('SIGINT'), 300);
    setTimeout(() => signals.emit('SIGINT'), 600);
    const r = await pending;
    expect(r.interrupted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(signals.listenerCount('SIGINT')).toBe(0);
  });

  it('captures all of stderr, even past the pipe buffer', async () => {
    const r = await runWithTimeout(`node -e "process.stderr.write('x'.repeat(200000))"`, 10_000, {
      captureStderr: true,
      signals: new EventEmitter()
    });
    expect(r.stderr).toHaveLength(200000);
  });
});

describe('runStep', () => {
  it('a non-policed non-zero exit fails', async () => {
    const runImpl = async () => result({ code: 1 });
    await expect(
      runStep(step(), { allowStderr: false, allowlist: [], runImpl, ...quiet })
    ).rejects.toBeInstanceOf(StepFailure);
  });

  it('a non-policed step ignores stderr', async () => {
    const runImpl = async () => result({ stderr: 'noise' });
    await expect(
      runStep(step(), { allowStderr: false, allowlist: [], runImpl, ...quiet })
    ).resolves.toBe('passed');
  });

  it('a policed clean exit with unexpected stderr fails', async () => {
    const runImpl = async () => result({ stderr: 'Error: boom' });
    await expect(
      runStep(step({ policeStderr: true }), {
        allowStderr: false,
        allowlist: [],
        runImpl,
        ...quiet
      })
    ).rejects.toBeInstanceOf(StepFailure);
  });

  it('--allow-stderr downgrades unexpected stderr to a warning', async () => {
    const runImpl = async () => result({ stderr: 'Error: boom' });
    const errors: string[] = [];
    const outcome = await runStep(step({ policeStderr: true }), {
      allowStderr: true,
      allowlist: [],
      runImpl,
      ...quiet,
      error: (m) => errors.push(m)
    });
    expect(outcome).toBe('allowed-stderr');
    expect(errors.join('\n')).toContain('allowed by --allow-stderr');
  });

  it('--allow-stderr with clean stderr is an ordinary pass', async () => {
    const runImpl = async () => result({});
    await expect(
      runStep(step({ policeStderr: true }), { allowStderr: true, allowlist: [], runImpl, ...quiet })
    ).resolves.toBe('passed');
  });

  it('allowlisted stderr passes', async () => {
    const runImpl = async () => result({ stderr: '[WebServer] up' });
    await expect(
      runStep(step({ policeStderr: true }), {
        allowStderr: false,
        allowlist: [{ pattern: /^\[WebServer\]/, reason: 'r' }],
        runImpl,
        ...quiet
      })
    ).resolves.toBe('passed');
  });

  it('every step child gets CHREODE_SIGNOFF=1, keeping the caller env', async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    const runImpl = async (_cmd: string, _ms: number, o: { env?: NodeJS.ProcessEnv }) => {
      seen = o.env;
      return result({});
    };
    await runStep(step(), {
      allowStderr: false,
      allowlist: [],
      env: { FOO: 'bar' },
      runImpl,
      ...quiet
    });
    expect(seen).toMatchObject({ FOO: 'bar', CHREODE_SIGNOFF: '1' });
  });

  it('a timeout fails even if the exit code looks clean', async () => {
    const runImpl = async () => result({ code: null, timedOut: true });
    await expect(
      runStep(step(), { allowStderr: true, allowlist: [], runImpl, ...quiet })
    ).rejects.toThrow('timed out');
  });
});

describe('runSteps', () => {
  function lock(events: string[]): MachineLock {
    return {
      acquire: async () => {
        events.push('acquire');
        return async () => {
          events.push('release');
        };
      }
    };
  }

  it('an empty plan touches no lock', async () => {
    const events: string[] = [];
    expect(await runSteps([], lock(events), async () => 'passed')).toEqual([]);
    expect(events).toEqual([]);
  });

  it('runs steps in order inside the lock', async () => {
    const events: string[] = [];
    await runSteps([step({ label: 'a' }), step({ label: 'b' })], lock(events), async (s) => {
      events.push(s.label);
      return 'passed';
    });
    expect(events).toEqual(['acquire', 'a', 'b', 'release']);
  });

  it('returns the labels whose stderr --allow-stderr let pass', async () => {
    const steps = [step({ label: 'a' }), step({ label: 'b' }), step({ label: 'c' })];
    const allowed = await runSteps(steps, lock([]), async (s) =>
      s.label === 'b' ? 'allowed-stderr' : 'passed'
    );
    expect(allowed).toEqual(['b']);
  });

  it('releases the lock and stops at the first failure', async () => {
    const events: string[] = [];
    const run = async (s: PlannedStep) => {
      events.push(s.label);
      if (s.label === 'a') throw new StepFailure('a', 'failed');
      return 'passed' as const;
    };
    await expect(
      runSteps([step({ label: 'a' }), step({ label: 'b' })], lock(events), run)
    ).rejects.toBeInstanceOf(StepFailure);
    expect(events).toEqual(['acquire', 'a', 'release']);
  });
});

describe('runStepAttempt', () => {
  const policed = step({ policeStderr: true });
  const web = [{ pattern: /^\[WebServer\]/, reason: 'r' }];
  const attempt = (s: PlannedStep, r: Partial<RunResult>, o: Partial<StepRunOptions> = {}) =>
    runStepAttempt(
      s,
      { allowStderr: false, allowlist: [], runImpl: async () => result(r), ...quiet, ...o },
      {},
      () => {}
    );

  // name, step, run result, options, outcome, exitCode
  const cases: [
    string,
    PlannedStep,
    Partial<RunResult>,
    Partial<StepRunOptions>,
    string,
    number | null
  ][] = [
    ['a non-policed non-zero exit', step(), { code: 1 }, {}, 'failed', 1],
    ['a non-policed step that wrote stderr', step(), { stderr: 'noise' }, {}, 'passed', 0],
    ['a policed non-zero exit', policed, { code: 2, stderr: 'x' }, {}, 'failed', 2],
    [
      'a policed clean exit with unexpected stderr',
      policed,
      { stderr: 'Error: boom' },
      {},
      'failed-stderr',
      0
    ],
    [
      'unexpected stderr under --allow-stderr',
      policed,
      { stderr: 'Error: boom' },
      { allowStderr: true },
      'allowed-stderr',
      0
    ],
    ['clean stderr under --allow-stderr', policed, {}, { allowStderr: true }, 'passed', 0],
    ['allowlisted stderr', policed, { stderr: '[WebServer] up' }, { allowlist: web }, 'passed', 0],
    [
      'a timeout, whatever else is true',
      step(),
      { code: null, timedOut: true },
      { allowStderr: true },
      'timed-out',
      null
    ],
    ['an interrupt', step(), { code: null, interrupted: true }, {}, 'interrupted', null]
  ];
  it.each(cases)('%s', async (_name, s, r, o, outcome, exitCode) => {
    const a = await attempt(s, r, o);
    expect(a).toMatchObject({ outcome, exitCode });
    expect(a.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('prints the lines runStep prints', async () => {
    const errors: string[] = [];
    const error = (m: string) => void errors.push(m);
    await attempt(step(), { code: null, timedOut: true }, { error });
    await attempt(step(), { code: null, interrupted: true }, { error });
    await attempt(step(), { code: 1 }, { error });
    await attempt(policed, { stderr: 'Error: boom' }, { error });
    await attempt(policed, { stderr: 'Error: boom' }, { error, allowStderr: true });
    expect(errors[0]).toBe(timeoutMessage('test', 10_000));
    expect(errors[1]).toBe('\n[chreode] INTERRUPTED at: test');
    expect(errors[2]).toBe('\n[chreode] FAILED at: test (exit 1)');
    expect(errors[3]).toContain('it exited 0 but wrote unexpected stderr');
    expect(errors[4]).toContain('allowed by --allow-stderr');
  });

  it("builds the environment from the options' env, CHREODE_SIGNOFF=1, then the env argument", async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    const runImpl = async (_cmd: string, _ms: number, o: RunOptions) => {
      seen = o.env;
      return result({});
    };
    await runStepAttempt(
      step(),
      {
        allowStderr: false,
        allowlist: [],
        env: { FOO: 'bar', A: 'opts', CHREODE_SIGNOFF: '0' },
        runImpl,
        ...quiet
      },
      { A: 'grant', CHREODE_GRANT: 'g1' },
      () => {}
    );
    expect(seen).toEqual({ FOO: 'bar', A: 'grant', CHREODE_SIGNOFF: '1', CHREODE_GRANT: 'g1' });
  });

  it('hands its onSpawn to the run, and returns an attempt when it is never called', async () => {
    const pids: number[] = [];
    const spawning = async (_cmd: string, _ms: number, o: RunOptions) => {
      o.onSpawn?.(4242);
      return result({});
    };
    const opts = { allowStderr: false, allowlist: [], ...quiet };
    await runStepAttempt(step(), { ...opts, runImpl: spawning }, {}, (pid) => void pids.push(pid));
    const never = await runStepAttempt(
      step(),
      { ...opts, runImpl: async () => result({ code: 1 }) },
      {},
      (pid) => void pids.push(pid)
    );
    expect(pids).toEqual([4242]);
    expect(never).toMatchObject({ outcome: 'failed', exitCode: 1 });
  });

  it('takes durationMs from the injected now: one reading before the run, one when it resolves', async () => {
    const readings = [1000, 1250];
    let reads = 0;
    const readsAtRun: number[] = [];
    const runImpl = async () => {
      readsAtRun.push(reads);
      return result({});
    };
    const a = await runStepAttempt(
      step(),
      { allowStderr: false, allowlist: [], runImpl, now: () => readings[reads++]!, ...quiet },
      {},
      () => {}
    );
    expect(a.durationMs).toBe(250);
    expect(readsAtRun).toEqual([1]);
    expect(reads).toBe(2);
  });
});
