import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { JobRecord, RunReport } from '../../src/index.js';
import type { LogRecord, SchedulerStatus } from '../../src/scheduler/contract/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(ROOT, 'dist/cli.js');
const FIX = join(ROOT, 'test/fixtures/scheduler');
const BLOCK = join(FIX, 'block.mjs');
const TOUCH = join(FIX, 'touch.mjs');

const STRIPPED = [
  'CHREODE_GRANT',
  'CHREODE_TELEMETRY',
  'CHREODE_JOB',
  'CHREODE_LOCK_PATH',
  'CHREODE_NO_SCHEDULER'
] as const;

const POLICY = `{
  "policy": "fit-fifo",
  "params": {
    "settleMs": 0,
    "unknownBytes": 1,
    "maxRunning": 8,
    "brakePressureLevel": 5,
    "brakeSwapOutPagesPerSec": 1e12,
    "brakeKernelCpuCores": 1e6,
    "brakeLoadPerCore": 1e6
  }
}
`;

const config = (stepRun: string) => `export default {
  rules: [{ match: 'src/**', triggers: ['unit'] }],
  steps: [{ label: 'unit', run: ${JSON.stringify(stepRun)}, when: ['unit'] }],
  mediate: [{ match: 'vitest', use: 'npm test' }],
  flakes: {}
};
`;

const PACKAGE = `{
  "name": "sandbox",
  "private": true,
  "scripts": {
    "test": "vitest run",
    "build": "tsc -p ."
  }
}
`;

interface Sandbox {
  sched: string;
  dir: string;
  work: string;
  head: string;
  ranLog: string;
  env: NodeJS.ProcessEnv;
  path(name: string): string;
}

interface Done {
  status: number | null;
  pid: number;
  stdout: string;
  stderr: string;
  out: string;
}

interface Running {
  child: ChildProcess;
  exit: Promise<number | null>;
  text(stream: 'stdout' | 'stderr'): string;
  line(stream: 'stdout' | 'stderr', pattern: RegExp): Promise<RegExpMatchArray>;
}

type Rec<T extends LogRecord['type']> = Extract<LogRecord, { type: T }>;

beforeAll(() => {
  if (!existsSync(CLI)) {
    throw new Error(
      'test/integration/scheduler.spec.ts needs the built CLI (dist/cli.js). Run `npm test`, which builds first.'
    );
  }
});

/** The parent's env minus anything that would change chreode's, git's or vitest's behavior. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('CHREODE_') && !key.startsWith('GIT_') && !key.startsWith('VITEST')) {
      env[key] = value;
    }
  }
  return env;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: cleanEnv(),
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initRepo(path: string): void {
  git(path, 'config', 'user.email', 'signer@example.com');
  git(path, 'config', 'user.name', 'Signer');
  git(path, 'config', 'commit.gpgsign', 'false');
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

function commit(cwd: string, file: string, content: string, message: string): string {
  write(cwd, file, content);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function setup(stepRun = 'echo unit >> "$RAN_LOG"'): Sandbox {
  const sched = mkdtempSync(join(tmpdir(), 'chs-'));
  expect(Buffer.byteLength(join(sched, 'sock'))).toBeLessThan(100);
  writeFileSync(join(sched, 'policy.json'), POLICY);

  const dir = mkdtempSync(join(tmpdir(), 'chreode-it-'));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: cleanEnv() });
  mkdirSync(work);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: work, env: cleanEnv() });
  initRepo(work);
  git(work, 'remote', 'add', 'origin', origin);
  write(work, 'chreode.config.ts', config(stepRun));
  write(work, 'package.json', PACKAGE);
  write(work, 'src/a.ts', 'export const a = 1;\n');
  write(work, '.gitignore', '.chreode/\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'push', '-q', '-u', 'origin', 'main');
  git(work, 'checkout', '-q', '-b', 'feature');
  const head = commit(work, 'src/b.ts', 'export const b = 2;\n', 'feat: b');

  const ranLog = join(dir, 'ran.log');
  return {
    sched,
    dir,
    work,
    head,
    ranLog,
    env: {
      ...cleanEnv(),
      CHREODE_SCHEDULER_DIR: sched,
      RAN_LOG: ranLog,
      FIXTURES: FIX,
      CHREODE_CLI: CLI
    },
    path: (name) => join(dir, name)
  };
}

function cli(sb: Sandbox, args: string[], extraEnv: NodeJS.ProcessEnv = {}, input?: string): Done {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: sb.work,
    env: { ...sb.env, ...extraEnv },
    encoding: 'utf8',
    ...(input === undefined ? {} : { input })
  });
  return {
    status: r.status,
    pid: r.pid,
    stdout: r.stdout,
    stderr: r.stderr,
    out: `${r.stdout}${r.stderr}`
  };
}

function teardown(sb: Sandbox): Done {
  const stop = cli(sb, ['scheduler', 'stop']);
  rmSync(sb.sched, { recursive: true, force: true });
  rmSync(sb.dir, { recursive: true, force: true });
  return stop;
}

function watchChild(child: ChildProcess): Running {
  const streams = { stdout: '', stderr: '' };
  const listeners = new Set<() => void>();
  let closed = false;
  for (const name of ['stdout', 'stderr'] as const) {
    child[name]?.setEncoding('utf8');
    child[name]?.on('data', (chunk: string) => {
      streams[name] += chunk;
      for (const check of [...listeners]) check();
    });
  }
  const exit = new Promise<number | null>((done) => {
    child.on('close', (code) => {
      closed = true;
      for (const check of [...listeners]) check();
      done(code);
    });
  });
  return {
    child,
    exit,
    text: (stream) => streams[stream],
    line: (stream, pattern) =>
      new Promise((resolveLine, reject) => {
        const check = () => {
          const match = pattern.exec(streams[stream]);
          if (match) {
            listeners.delete(check);
            resolveLine(match);
          } else if (closed) {
            listeners.delete(check);
            reject(
              new Error(
                `process closed with no ${stream} match for ${pattern}\nstdout:\n${streams.stdout}\nstderr:\n${streams.stderr}`
              )
            );
          }
        };
        listeners.add(check);
        check();
      })
  };
}

function start(sb: Sandbox, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Running {
  return watchChild(
    spawn(process.execPath, [CLI, ...args], {
      cwd: sb.work,
      env: { ...sb.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    })
  );
}

function status(sb: Sandbox): SchedulerStatus {
  return JSON.parse(cli(sb, ['status', '--json']).stdout) as SchedulerStatus;
}

function logRecords(sb: Sandbox): LogRecord[] {
  const logDir = join(sb.sched, 'log');
  if (!existsSync(logDir)) return [];
  const records: LogRecord[] = [];
  for (const name of readdirSync(logDir)
    .filter((n) => n.endsWith('.jsonl'))
    .sort()) {
    const lines = readFileSync(join(logDir, name), 'utf8').split('\n');
    // The last piece has no newline after it: empty, or a line still being written.
    lines.pop();
    for (const text of lines) {
      if (text) records.push(JSON.parse(text) as LogRecord);
    }
  }
  return records;
}

function logged(sb: Sandbox, enough: (records: LogRecord[]) => boolean): Promise<LogRecord[]> {
  return new Promise((resolveLogged, reject) => {
    const watcher = watch(sb.sched, { recursive: true });
    const check = () => {
      try {
        const records = logRecords(sb);
        if (enough(records)) {
          watcher.close();
          resolveLogged(records);
        }
      } catch (err) {
        watcher.close();
        reject(err);
      }
    };
    watcher.on('change', check);
    check();
  });
}

function ofType<T extends LogRecord['type']>(records: LogRecord[], type: T): Rec<T>[] {
  return records.filter((r): r is Rec<T> => r.type === type);
}

describe('chreode scheduler, end to end: run jobs', { timeout: 60_000 }, () => {
  let sb: Sandbox;
  afterEach(() => {
    const stop = teardown(sb);
    expect(stop.status, stop.out).toBe(0);
  });

  it('each case gets a short scheduler directory, the policy file and a stripped environment', () => {
    sb = setup();
    expect(dirname(sb.sched)).toBe(tmpdir());
    expect(Buffer.byteLength(join(sb.sched, 'sock'))).toBeLessThan(100);
    expect(readFileSync(join(sb.sched, 'policy.json'), 'utf8')).toBe(POLICY);
    expect(sb.env.CHREODE_SCHEDULER_DIR).toBe(sb.sched);
    for (const name of STRIPPED) expect(sb.env[name]).toBeUndefined();
  });

  it('a blocked fixture exits when its directory is removed', async () => {
    sb = setup();
    const gone = mkdtempSync(join(tmpdir(), 'chs-'));
    const fixture = watchChild(
      spawn(process.execPath, [BLOCK, join(gone, 'release')], { stdio: ['ignore', 'pipe', 'pipe'] })
    );
    await fixture.line('stdout', /^ready$/m);
    rmSync(gone, { recursive: true, force: true });
    expect(await fixture.exit).toBe(1);
  });

  it('two run jobs are running at once, and their release records say they co-ran', async () => {
    sb = setup();
    const a = start(sb, ['run', '--label', 'a', '--', 'node', BLOCK, sb.path('release-a')]);
    const b = start(sb, ['run', '--label', 'b', '--', 'node', BLOCK, sb.path('release-b')]);
    await a.line('stdout', /^ready$/m);
    await b.line('stdout', /^ready$/m);

    const st = status(sb);
    expect(st.running.map((r) => r.unit.key.label).sort()).toEqual(['a', 'b']);
    expect(st.running.map((r) => r.origin)).toEqual(['run', 'run']);
    for (const r of st.running) expect(r.jobId).toMatch(/^[0-9a-f]{8}$/);
    expect(st.waiting).toEqual([]);

    writeFileSync(sb.path('release-a'), '');
    writeFileSync(sb.path('release-b'), '');
    expect(await a.exit).toBe(0);
    expect(await b.exit).toBe(0);

    const records = await logged(sb, (rs) => ofType(rs, 'release').length >= 2);
    const releases = ofType(records, 'release');
    expect(releases.map((r) => r.coRan)).toEqual([true, true]);
    expect(releases.flatMap((r) => r.coRanWith.map((k) => k.label)).sort()).toEqual(['a', 'b']);
  });

  it('a run job waits with a holds reason until the job holding the resource ends', async () => {
    sb = setup();
    const hold = ['--holds', 'port:4173'];
    const a = start(sb, [
      'run',
      '--label',
      'a',
      ...hold,
      '--',
      'node',
      BLOCK,
      sb.path('release-a')
    ]);
    await a.line('stdout', /^ready$/m);
    const b = start(sb, [
      'run',
      '--label',
      'b',
      ...hold,
      '--',
      'node',
      BLOCK,
      sb.path('release-b')
    ]);
    await b.line('stdout', /^\[chreode\] b: waiting for port:4173, held by a in /m);

    const st = status(sb);
    expect(st.running.map((r) => r.unit.key.label)).toEqual(['a']);
    expect(st.waiting).toHaveLength(1);
    expect(st.waiting[0]).toMatchObject({
      origin: 'run',
      unit: { key: { label: 'b' }, holds: ['port:4173'] },
      reason: { kind: 'holds', resource: 'port:4173', heldBy: { label: 'a' } }
    });

    writeFileSync(sb.path('release-a'), '');
    expect(await a.exit).toBe(0);
    await b.line('stdout', /^ready$/m);
    writeFileSync(sb.path('release-b'), '');
    expect(await b.exit).toBe(0);

    const records = await logged(sb, (rs) => ofType(rs, 'release').length >= 2);
    expect(ofType(records, 'release').map((r) => r.coRan)).toEqual([false, false]);
  });

  it('a job outlives its killed watcher, and wait returns its output and exit code', async () => {
    sb = setup();
    const w = start(sb, ['run', '--label', 'w', '--', 'node', BLOCK, sb.path('release'), '3']);
    const [, id] = await w.line('stderr', /^\[chreode\] job ([0-9a-f]{8}) submitted; /m);
    await w.line('stdout', /^ready$/m);
    w.child.kill('SIGKILL');
    await w.exit;

    writeFileSync(sb.path('release'), '');
    const result = cli(sb, ['wait', id!]);
    expect(result.status, result.out).toBe(3);
    expect(result.stdout).toMatch(/^ready$/m);

    const again = cli(sb, ['wait', id!, '--json']);
    expect(again.status, again.out).toBe(3);
    expect(JSON.parse(again.stdout) as JobRecord).toMatchObject({
      id,
      kind: 'run',
      state: 'failed',
      exitCode: 3
    });
  });

  it('cancel ends a job blocked by holds as cancelled, and its command never runs', async () => {
    sb = setup();
    const hold = ['--holds', 'port:4173'];
    const a = start(sb, [
      'run',
      '--label',
      'a',
      ...hold,
      '--',
      'node',
      BLOCK,
      sb.path('release-a')
    ]);
    await a.line('stdout', /^ready$/m);
    const b = start(sb, ['run', '--label', 'b', ...hold, '--', 'node', TOUCH, sb.path('touched')]);
    const [, id] = await b.line('stderr', /^\[chreode\] job ([0-9a-f]{8}) submitted; /m);
    await b.line('stdout', /^\[chreode\] b: waiting for port:4173, held by a in /m);

    const cancelled = cli(sb, ['cancel', id!]);
    expect(cancelled.status, cancelled.out).toBe(0);
    expect(cancelled.out).toContain('cancelled');
    expect(await b.exit).toBe(130);

    const record = cli(sb, ['wait', id!, '--json']);
    expect(record.status, record.out).toBe(130);
    expect(JSON.parse(record.stdout) as JobRecord).toMatchObject({
      id,
      state: 'cancelled',
      exitCode: 130
    });
    expect(existsSync(sb.path('touched'))).toBe(false);

    writeFileSync(sb.path('release-a'), '');
    expect(await a.exit).toBe(0);
  });

  it('--wait 1s on a blocked job exits 75 with the pending message', async () => {
    sb = setup();
    const hold = ['--holds', 'port:4173'];
    const a = start(sb, [
      'run',
      '--label',
      'a',
      ...hold,
      '--',
      'node',
      BLOCK,
      sb.path('release-a')
    ]);
    await a.line('stdout', /^ready$/m);

    const b = cli(sb, [
      'run',
      '--wait',
      '1s',
      '--label',
      'b',
      ...hold,
      '--',
      'node',
      TOUCH,
      sb.path('touched')
    ]);
    expect(b.status, b.out).toBe(75);
    const pending = /^\[chreode\] job ([0-9a-f]{8}) \(run\) is still (queued|running)/m.exec(
      b.stderr
    );
    expect(pending, b.stderr).not.toBeNull();
    const id = pending![1]!;
    expect(b.stderr).toContain(`[chreode] to keep waiting: npx chreode wait ${id}`);
    expect(existsSync(sb.path('touched'))).toBe(false);

    expect(cli(sb, ['cancel', id]).status).toBe(0);
    writeFileSync(sb.path('release-a'), '');
    expect(await a.exit).toBe(0);
  });

  it('CHREODE_NO_SCHEDULER=1 runs the command in its own process under the lock', () => {
    sb = setup();
    const r = cli(sb, ['run', '--', 'node', TOUCH, sb.path('touched')], {
      CHREODE_NO_SCHEDULER: '1',
      LOCK_PROBE: join(sb.sched, 'leader.lock.lock')
    });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('submitted');
    const ran = JSON.parse(readFileSync(sb.path('touched'), 'utf8')) as {
      ppid: number;
      lock: boolean;
    };
    expect(ran.ppid).toBe(r.pid);
    expect(ran.lock).toBe(true);
    expect(existsSync(join(sb.sched, 'jobs'))).toBe(false);
    expect(existsSync(join(sb.sched, 'sock'))).toBe(false);
    expect(existsSync(join(sb.sched, 'log'))).toBe(false);
    expect(existsSync(join(sb.sched, 'daemon.log'))).toBe(false);
  });

  it('scheduler report counts the units of two run jobs', async () => {
    sb = setup();
    expect(cli(sb, ['run', '--', 'node', TOUCH, sb.path('one')]).status).toBe(0);
    expect(cli(sb, ['run', '--', 'node', TOUCH, sb.path('two')]).status).toBe(0);
    await logged(sb, (rs) => ofType(rs, 'release').length >= 2);

    const r = cli(sb, ['scheduler', 'report', '--json']);
    expect(r.status, r.out).toBe(0);
    expect((JSON.parse(r.stdout) as { units: number }).units).toBeGreaterThan(0);
  });
});

describe('chreode scheduler, end to end: check', { timeout: 60_000 }, () => {
  let sb: Sandbox;
  afterEach(() => {
    const stop = teardown(sb);
    expect(stop.status, stop.out).toBe(0);
  });
  const ran = () => readFileSync(sb.ranLog, 'utf8').split('\n').filter(Boolean);
  const checkNote = () =>
    execFileSync('git', ['notes', '--ref=chreode-check', 'show', sb.head], {
      cwd: sb.work,
      env: cleanEnv(),
      encoding: 'utf8'
    }).trim();

  it('a step that fails in company is rerun alone, passes, and leaves a flake event', async () => {
    sb = setup(`node "$FIXTURES/once.mjs" "$MARKER"`);
    const company = start(sb, [
      'run',
      '--label',
      'company',
      '--',
      'node',
      BLOCK,
      sb.path('release')
    ]);
    await company.line('stdout', /^ready$/m);

    const check = start(sb, ['check', '--json'], { MARKER: sb.path('marker') });
    await check.line(
      'stderr',
      /^\[chreode\] unit failed while other work was running; rerunning it alone$/m
    );
    writeFileSync(sb.path('release'), '');
    expect(await company.exit).toBe(0);
    expect(await check.exit).toBe(0);
    await check.line('stderr', /^\[chreode\] unit passed alone: recorded as a flake$/m);

    const report = JSON.parse(check.text('stdout')) as RunReport;
    expect(report.exitCode).toBe(0);
    expect(report.steps).toHaveLength(1);
    expect(report.steps[0]).toMatchObject({
      label: 'unit',
      outcome: 'passed-on-rerun',
      exitCode: 1,
      rerun: { passed: true, exitCode: 0 }
    });

    const events = readFileSync(join(sb.work, '.chreode/flakes.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'load',
      runner: 'step',
      project: '',
      file: 'unit',
      title: 'failed under load, passed alone',
      firstAttemptError: 'exit code 1'
    });
  });

  it('a second check finds the check note and has nothing to do', () => {
    sb = setup();
    const first = cli(sb, ['check', '--json']);
    expect(first.status, first.out).toBe(0);
    expect((JSON.parse(first.stdout) as RunReport).steps.map((s) => s.label)).toEqual(['unit']);
    expect(ran()).toEqual(['unit']);
    expect(checkNote()).toBe('unit');

    const second = cli(sb, ['check', '--json']);
    expect(second.status, second.out).toBe(0);
    expect(JSON.parse(second.stdout) as RunReport).toEqual({ exitCode: 0, steps: [] });
    expect(ran()).toEqual(['unit']);
  });

  it('the same check started twice at once joins the first job', async () => {
    sb = setup('echo unit >> "$RAN_LOG" && node "$FIXTURES/block.mjs" "$RELEASE"');
    const env = { RELEASE: sb.path('release') };
    const first = start(sb, ['check'], env);
    const [, id] = await first.line('stderr', /^\[chreode\] job ([0-9a-f]{8}) submitted; /m);
    await first.line('stdout', /^ready$/m);

    const second = start(sb, ['check'], env);
    const [, joined] = await second.line(
      'stderr',
      /^\[chreode\] joined job ([0-9a-f]{8}), already (queued|running)$/m
    );
    expect(joined).toBe(id);

    writeFileSync(sb.path('release'), '');
    expect(await first.exit).toBe(0);
    expect(await second.exit).toBe(0);
    expect(ran()).toEqual(['unit']);
    const jobs = JSON.parse(cli(sb, ['jobs', '--all', '--json']).stdout) as JobRecord[];
    expect(jobs.map((j) => j.id)).toEqual([id]);
  });

  it('a step that runs chreode run inside its grant adds no second request', () => {
    sb = setup('node "$CHREODE_CLI" run -- node "$FIXTURES/touch.mjs" "$TOUCHED"');
    const r = cli(sb, ['check'], { TOUCHED: sb.path('touched') });
    expect(r.status, r.out).toBe(0);
    expect(existsSync(sb.path('touched'))).toBe(true);

    const enqueued = ofType(logRecords(sb), 'enqueue');
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.request.origin).toBe('check');
    expect(enqueued[0]!.request.units.map((u) => u.key.label)).toEqual(['unit']);
    const jobs = JSON.parse(cli(sb, ['jobs', '--all', '--json']).stdout) as JobRecord[];
    expect(jobs.map((j) => j.kind)).toEqual(['check']);
  });
});

const HOOK = { type: 'command', command: 'npx --no-install chreode hook' };
const HOOK_SETTINGS = {
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [HOOK] }],
    SessionStart: [{ hooks: [HOOK] }],
    SubagentStart: [{ hooks: [HOOK] }]
  }
};

describe('chreode scheduler, end to end: hook and install', { timeout: 60_000 }, () => {
  let sb: Sandbox;
  afterEach(() => {
    const stop = teardown(sb);
    expect(stop.status, stop.out).toBe(0);
  });
  const bash = (command: string) =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

  it('hook denies a mediated command and says nothing for an unmediated one', () => {
    sb = setup();
    const denied = cli(sb, ['hook'], {}, bash('npx vitest run src/a.spec.ts'));
    expect(denied.status, denied.out).toBe(0);
    expect(JSON.parse(denied.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          '[chreode] `vitest` runs through the test queue here. Use: npm test'
      }
    });

    const allowed = cli(sb, ['hook'], {}, bash('git status'));
    expect(allowed.status, allowed.out).toBe(0);
    expect(allowed.stdout).toBe('');
  });

  it('hook answers SessionStart with context naming the mediated command and its replacement', () => {
    sb = setup();
    const r = cli(sb, ['hook'], {}, JSON.stringify({ hook_event_name: 'SessionStart' }));
    expect(r.status, r.out).toBe(0);
    const answer = JSON.parse(r.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(answer.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(answer.hookSpecificOutput.additionalContext.split('\n')).toEqual([
      "[chreode] Heavy commands in this repo run through chreode's test queue, so the machine is not overloaded.",
      'Instead of `vitest`, use: npm test',
      'For any other heavy command, use: npx chreode run -- <command>',
      'To run the steps your changes need without pushing, use: npx chreode check',
      'These behave like any command: the output is printed as it arrives, and the exit status is the result.',
      'Do not tee or redirect the output to keep it. chreode stores it, and `npx chreode wait <job>` prints it again.',
      'If a run says its result is pending, it names a `chreode wait <job>` command. Run that to get the result.'
    ]);
  });

  it('install --no-protect wraps the mediated script, installs three hooks, and is idempotent', () => {
    sb = setup();
    const pkg = join(sb.work, 'package.json');
    const settings = join(sb.work, '.claude/settings.json');

    const first = cli(sb, ['install', '--no-protect']);
    expect(first.status, first.out).toBe(0);
    const pkgText = readFileSync(pkg, 'utf8');
    expect(JSON.parse(pkgText)).toEqual({
      name: 'sandbox',
      private: true,
      scripts: { test: 'chreode run --label test -- vitest run', build: 'tsc -p .' }
    });
    const settingsText = readFileSync(settings, 'utf8');
    expect(JSON.parse(settingsText)).toEqual(HOOK_SETTINGS);
    expect(first.out).toContain('[chreode] wrapped test: chreode run --label test -- vitest run');
    expect(first.out).toContain('[chreode] package.json: 1 script wrapped');
    expect(first.out).toContain(
      '[chreode] .claude/settings.json: added hooks for PreToolUse, SessionStart, SubagentStart'
    );
    expect(first.out).toContain(
      '[chreode] install: wrap-scripts ok, hook install ok, protect skipped'
    );
    expect(first.out).toContain('[chreode] review and commit: package.json, .claude/settings.json');

    const second = cli(sb, ['install', '--no-protect']);
    expect(second.status, second.out).toBe(0);
    expect(readFileSync(pkg, 'utf8')).toBe(pkgText);
    expect(readFileSync(settings, 'utf8')).toBe(settingsText);
    expect(second.out).toContain('[chreode] package.json: nothing to wrap');
    expect(second.out).toContain('[chreode] .claude/settings.json: hooks already installed');
    expect(second.out).not.toContain('[chreode] review and commit');
  });
});

function startVitest(sb: Sandbox, config: string, extraEnv: NodeJS.ProcessEnv): Running {
  return watchChild(
    spawn(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--config', config], {
      cwd: ROOT,
      env: { ...sb.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    })
  );
}

function appears(path: string, proc: Running): Promise<void> {
  return new Promise((done, reject) => {
    const watcher = watch(dirname(path), () => {
      if (!existsSync(path)) return;
      watcher.close();
      done();
    });
    void proc.exit.then(() => {
      if (existsSync(path)) return;
      watcher.close();
      reject(
        new Error(
          `process exited before ${path} appeared\nstdout:\n${proc.text('stdout')}\nstderr:\n${proc.text('stderr')}`
        )
      );
    });
    if (existsSync(path)) {
      watcher.close();
      done();
    }
  });
}

describe('chreode scheduler, end to end: the gate', { timeout: 60_000 }, () => {
  let sb: Sandbox;
  afterEach(() => {
    const stop = teardown(sb);
    expect(stop.status, stop.out).toBe(0);
  });

  it('a gated vitest run is a direct unit, and its telemetry reaches the log', async () => {
    sb = setup();
    const ready = sb.path('gated-ready');
    const release = sb.path('gated-release');
    const run = startVitest(sb, 'test/fixtures/scheduler/gated/vitest.config.ts', {
      GATED_READY: ready,
      GATED_RELEASE: release
    });
    await appears(ready, run);

    const st = status(sb);
    expect(st.running).toHaveLength(1);
    expect(st.running[0]).toMatchObject({
      origin: 'direct',
      jobId: null,
      unit: { key: { label: 'gated' }, holds: [] }
    });

    writeFileSync(release, '');
    expect(await run.exit).toBe(0);

    const records = await logged(sb, (rs) => ofType(rs, 'telemetry').length >= 1);
    const [telemetry] = ofType(records, 'telemetry');
    expect(telemetry!.grantId).toBe(st.running[0]!.grantId);
    expect(telemetry!.records).toContainEqual(
      expect.objectContaining({
        type: 'file',
        runner: 'vitest',
        project: 'gated',
        file: 'test/fixtures/scheduler/gated/pass.fixture.ts',
        tests: 1,
        failed: 0
      })
    );
  });
});
