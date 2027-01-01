import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PlannedStep } from '../signoff/plan.js';
import { keepOutput } from './output.js';
import {
  runStepAttempt,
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
  rerun: true,
  after: [],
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

  it('a step that had ended when it is asked to stop keeps its result', async () => {
    const stop = new AbortController();
    const r = await runWithTimeout('exit 3', 10_000, {
      signals: new EventEmitter(),
      stop: stop.signal,
      onSpawn: (pid) => {
        // Blocks until the child has exited, which Node cannot have heard of yet.
        const state = () => execFileSync('ps', ['-o', 'stat=', '-p', String(pid)]).toString();
        while (!state().startsWith('Z'));
        stop.abort();
      }
    });
    expect(r).toMatchObject({ code: 3, stopped: false });
  });

  it('an interrupt while a step is being stopped makes it interrupted', async () => {
    const signals = new EventEmitter();
    const stop = new AbortController();
    const pipe = join(mkdtempSync(join(tmpdir(), 'chreode-step-')), 'pipe');
    execFileSync('mkfifo', [pipe]);
    const pending = runStepAttempt(
      step({
        command: `trap 'echo stopping > ${pipe}; read x < ${pipe}' TERM; echo up > ${pipe}; sleep 60 & wait`
      }),
      {
        allowStderr: false,
        allowlist: [],
        ...quiet,
        stop: stop.signal,
        runImpl: (cmd, ms, o) => runWithTimeout(cmd, ms, { ...o, signals })
      },
      {},
      () => {}
    );
    await readFile(pipe);
    stop.abort();
    await readFile(pipe);
    signals.emit('SIGINT');
    signals.emit('SIGINT');
    expect((await pending).outcome).toBe('interrupted');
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
    ['an interrupt', step(), { code: null, interrupted: true }, {}, 'interrupted', null],
    [
      'an interrupt the step outlived until its timeout',
      step(),
      { code: null, interrupted: true, timedOut: true },
      {},
      'interrupted',
      null
    ]
  ];
  it.each(cases)('%s', async (_name, s, r, o, outcome, exitCode) => {
    const a = await attempt(s, r, o);
    expect(a).toMatchObject({ outcome, exitCode });
    expect(a.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('prints the timeout, interrupt, failure and stderr lines', async () => {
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

  it('does not pass on an allowance from before a grant that has none', async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    const runImpl = async (_cmd: string, _ms: number, o: RunOptions) => {
      seen = o.env;
      return result({});
    };
    await runStepAttempt(
      step(),
      { allowStderr: false, allowlist: [], env: { CHREODE_CORES: '12' }, runImpl, ...quiet },
      { CHREODE_GRANT: 'g1' },
      () => {}
    );
    expect(seen).not.toHaveProperty('CHREODE_CORES');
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

describe('runStepAttempt with its output kept apart', () => {
  /** Runs real commands at once; every line printed, in order, from whichever step. */
  async function run(steps: PlannedStep[], over: Partial<StepRunOptions> = {}) {
    let printed = '';
    const opts: StepRunOptions = {
      allowStderr: false,
      allowlist: [],
      keepOutput: true,
      log: (m) => void (printed += `${m}\n`),
      error: (m) => void (printed += `${m}\n`),
      writeStdout: (b) => void (printed += Buffer.from(b).toString()),
      writeStderr: (s) => void (printed += s),
      now: () => 0,
      ...over
    };
    const attempts = await Promise.all(steps.map((s) => runStepAttempt(s, opts, {}, () => {})));
    const files = [...printed.matchAll(/\(output: (.+)\)/g)].map((m) => m[1]!);
    return { attempts, printed, files };
  }

  it('prints each step whole as it ends, with a line as it starts, and deletes the files', async () => {
    const pipe = join(mkdtempSync(join(tmpdir(), 'chreode-step-')), 'pipe');
    execFileSync('mkfifo', [pipe]);
    const a = `echo a1; read x < ${pipe}; echo a2 >&2; printf a3; exit 3`;
    const b = `echo b1; echo go > ${pipe}; echo b2`;
    const { attempts, printed, files } = await run([
      step({ label: 'a', command: a }),
      step({ label: 'b/x', command: b })
    ]);
    expect(attempts.map((x) => x.outcome)).toEqual(['failed', 'passed']);
    const started =
      `[chreode] a: started: ${a} (output: ${files[0]})\n` +
      `[chreode] b/x: started: ${b} (output: ${files[1]})\n`;
    const blockA = '[chreode] a: failed in 0s\na1\na2\na3\n\n[chreode] FAILED at: a (exit 3)\n';
    const blockB = '[chreode] b/x: passed in 0s\nb1\nb2\n';
    expect([started + blockA + blockB, started + blockB + blockA]).toContain(printed);
    expect(files.filter((f) => existsSync(f))).toEqual([]);
  });

  it('prints policed stderr after the output, as a failure', async () => {
    const { printed } = await run([
      step({ policeStderr: true, command: 'echo out; echo bad >&2' })
    ]);
    expect(printed).toMatch(/: failed in 0s\nout\n\n\[chreode\] FAILED at: test: [^]*\nbad\n$/);
  });

  it('prints nothing of a step stopped to run again, and deletes its file', async () => {
    const { attempts, printed, files } = await run([step({ policeStderr: true })], {
      runImpl: async (_cmd, _ms, o) => {
        writeSync(o.outputFd!, 'half');
        return result({ code: null, stopped: true, stderr: 'bad' });
      }
    });
    expect(attempts[0]!.outcome).toBe('requeued');
    expect(printed).toBe(`[chreode] test: started: true (output: ${files[0]})\n`);
    expect(existsSync(files[0]!)).toBe(false);
  });

  it('prints what an interrupted step wrote', async () => {
    const signals = new EventEmitter();
    const { printed, files } = await run([step({ command: 'echo early; kill -TERM $$' })], {
      runImpl: async (cmd, ms, o) => ({
        ...(await runWithTimeout(cmd, ms, { ...o, signals })),
        interrupted: true
      })
    });
    expect(printed).toMatch(/: interrupted in 0s\nearly\n\n\[chreode\] INTERRUPTED at: test\n$/);
    expect(existsSync(files[0]!)).toBe(false);
  });

  it('lets the output straight through when it cannot be kept', async () => {
    let fd: number | undefined = -1;
    const { attempts, printed } = await run([step()], {
      openOutput: (label) => keepOutput(label, '/no/such/dir'),
      runImpl: async (_cmd, _ms, o) => {
        fd = o.outputFd;
        return result({});
      }
    });
    expect(fd).toBeUndefined();
    expect(attempts[0]!.outcome).toBe('passed');
    expect(printed).toBe('[chreode] test: started: true\n[chreode] test: passed in 0s\n');
  });
});
