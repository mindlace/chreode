import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JobRecord, RunReport } from '../../src/index.js';
import { HOOK_COMMAND } from '../../src/scheduler/contract/index.js';
import type { LogRecord, SchedulerStatus } from '../../src/scheduler/contract/index.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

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
    "brakeLoadPerCore": 1e6,
    "cpuFraction": 1e6,
    "busyWaitMs": 0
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

const HOOK = { type: 'command', command: HOOK_COMMAND };
const HOOK_SETTINGS = {
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [HOOK] }],
    SessionStart: [{ hooks: [HOOK] }],
    SubagentStart: [{ hooks: [HOOK] }]
  }
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The case's release socket. A blocking fixture connects and writes its name on one
 * line; the test lets it go by writing an exit code on one line to that connection.
 */
interface Release {
  path: string;
  /** Resolves once the fixture of this name has connected; rejects if `proc` closes first. */
  connected(name: string, proc?: Running): Promise<void>;
  /** Writes the exit code to the connection of the fixture of this name. */
  release(name: string, code?: number): void;
  /** Closes the socket and every connection, which ends every fixture still blocked. */
  close(): Promise<void>;
}

interface Sandbox {
  sched: string;
  dir: string;
  work: string;
  head: string;
  ranLog: string;
  env: NodeJS.ProcessEnv;
  release: Release;
  children: ChildProcess[];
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
  out(): string;
}

type Rec<T extends LogRecord['type']> = Extract<LogRecord, { type: T }>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function listen(path: string): Promise<Release> {
  const sockets = new Set<Socket>();
  const named = new Map<string, Socket>();
  const waiters = new Map<string, (() => void)[]>();
  let closing: Promise<void> | undefined;

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    let name: string | undefined;
    socket.on('data', (chunk: string) => {
      if (name !== undefined) return;
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      name = buffer.slice(0, end);
      named.set(name, socket);
      for (const wake of waiters.get(name) ?? []) wake();
      waiters.delete(name);
    });
  });

  const release: Release = {
    path,
    connected: (name, proc) =>
      new Promise((done, reject) => {
        if (named.has(name)) {
          done();
          return;
        }
        waiters.set(name, [...(waiters.get(name) ?? []), done]);
        void proc?.exit.then((code) => {
          if (named.has(name)) return;
          reject(
            new Error(`process exited ${code} before fixture ${name} connected\n${proc.out()}`)
          );
        });
      }),
    release: (name, code = 0) => {
      const socket = named.get(name);
      if (!socket) throw new Error(`no fixture named ${name} has connected`);
      socket.write(`${code}\n`);
    },
    close: () => {
      closing ??= new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      });
      return closing;
    }
  };

  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(path, () => done(release));
  });
}

/** The sandbox of the running case, torn down by the file's `afterEach`. */
let current: Sandbox | undefined;

async function setup(stepRun = 'echo unit >> "$RAN_LOG"'): Promise<Sandbox> {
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

  const releasePath = join(sched, 'release');
  expect(Buffer.byteLength(releasePath)).toBeLessThan(100);
  const release = await listen(releasePath);

  const ranLog = join(dir, 'ran.log');
  current = {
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
      CHREODE_CLI: CLI,
      RELEASE: releasePath
    },
    release,
    children: [],
    path: (name) => join(dir, name)
  };
  return current;
}

async function teardown(sb: Sandbox): Promise<Done> {
  await sb.release.close();
  for (const child of sb.children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  const stop = cli(sb, ['scheduler', 'stop']);
  rmSync(sb.sched, { recursive: true, force: true });
  rmSync(sb.dir, { recursive: true, force: true });
  return stop;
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

/** Starts a child the case owns; teardown kills it if it is still alive. */
function spawnChild(
  sb: Sandbox,
  command: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  cwd = sb.work
): Running {
  const child = spawn(command, args, {
    cwd,
    env: { ...sb.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  sb.children.push(child);
  const streams = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const) {
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk: string) => {
      streams[name] += chunk;
    });
  }
  const exit = new Promise<number | null>((done) => {
    child.on('close', (code) => done(code));
  });
  return {
    child,
    exit,
    text: (stream) => streams[stream],
    out: () => `stdout:\n${streams.stdout}\nstderr:\n${streams.stderr}`
  };
}

function start(sb: Sandbox, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Running {
  return spawnChild(sb, process.execPath, [CLI, ...args], extraEnv);
}

function startVitest(sb: Sandbox, config: string, extraEnv: NodeJS.ProcessEnv): Running {
  return spawnChild(
    sb,
    join(ROOT, 'node_modules/.bin/vitest'),
    // The runner loader evaluates the config in place, so nothing is bundled into the checkout.
    ['run', '--config', config, '--configLoader', 'runner'],
    extraEnv,
    ROOT
  );
}

/** The command a job runs to block until the test releases the fixture `name`. */
function block(sb: Sandbox, name: string): string[] {
  return ['node', BLOCK, sb.release.path, name];
}

/** Reads chreode's state again until `check` passes: the one wait for what chreode writes. */
function reread<T>(check: () => T): Promise<T> {
  return vi.waitFor(check, { timeout: 45_000, interval: 50 });
}

/** Re-reads what a process has written until `pattern` matches it. */
function shows(
  proc: Running,
  stream: 'stdout' | 'stderr',
  pattern: RegExp
): Promise<RegExpMatchArray> {
  return reread(() => {
    const match = pattern.exec(proc.text(stream));
    expect(match, `no ${stream} match for ${pattern}\n${proc.out()}`).not.toBeNull();
    return match!;
  });
}

function status(sb: Sandbox): SchedulerStatus {
  const r = cli(sb, ['status', '--json']);
  expect(r.status, r.out).toBe(0);
  return JSON.parse(r.stdout) as SchedulerStatus;
}

function allJobs(sb: Sandbox): JobRecord[] {
  const r = cli(sb, ['jobs', '--all', '--json']);
  expect(r.status, r.out).toBe(0);
  return JSON.parse(r.stdout) as JobRecord[];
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

/** Re-reads the scheduler's log until it holds at least `count` records of `type`. */
function logged<T extends LogRecord['type']>(
  sb: Sandbox,
  type: T,
  count: number
): Promise<Rec<T>[]> {
  return reread(() => {
    const records = ofType(logRecords(sb), type);
    expect(records.length, `${type} records in the log`).toBeGreaterThanOrEqual(count);
    return records;
  });
}

function ofType<T extends LogRecord['type']>(records: LogRecord[], type: T): Rec<T>[] {
  return records.filter((r): r is Rec<T> => r.type === type);
}

const ran = (sb: Sandbox) => readFileSync(sb.ranLog, 'utf8').split('\n').filter(Boolean);

const checkNote = (sb: Sandbox) =>
  execFileSync('git', ['notes', '--ref=chreode-check', 'show', sb.head], {
    cwd: sb.work,
    env: cleanEnv(),
    encoding: 'utf8'
  }).trim();

const bash = (command: string) =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeAll(() => {
  if (!existsSync(CLI)) {
    throw new Error(
      'test/integration/scheduler.spec.ts needs the built CLI (dist/cli.js). Run `npm test`, which builds first.'
    );
  }
});

afterEach(async () => {
  // Taken and cleared first, so a case whose setup failed never tears down another's sandbox.
  const sb = current;
  current = undefined;
  if (!sb) return;
  const stop = await teardown(sb);
  expect(stop.status, stop.out).toBe(0);
});

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

describe('chreode scheduler, end to end: run jobs', { timeout: 60_000 }, () => {
  it('each case gets a short scheduler directory, the policy file and a stripped environment', async () => {
    const sb = await setup();
    expect(dirname(sb.sched)).toBe(tmpdir());
    expect(Buffer.byteLength(join(sb.sched, 'sock'))).toBeLessThan(100);
    expect(dirname(sb.release.path)).toBe(sb.sched);
    expect(Buffer.byteLength(sb.release.path)).toBeLessThan(100);
    expect(readFileSync(join(sb.sched, 'policy.json'), 'utf8')).toBe(POLICY);
    expect(sb.env.CHREODE_SCHEDULER_DIR).toBe(sb.sched);
    for (const name of STRIPPED) expect(sb.env[name]).toBeUndefined();
  });

  it('a blocked fixture exits 1 when its connection closes, and when it cannot connect', async () => {
    const sb = await setup();
    const fixture = spawnChild(sb, process.execPath, [BLOCK, sb.release.path, 'probe']);
    await sb.release.connected('probe', fixture);
    await sb.release.close();
    expect(await fixture.exit, fixture.out()).toBe(1);

    const lone = spawnChild(sb, process.execPath, [BLOCK, join(sb.dir, 'no-socket'), 'lone']);
    expect(await lone.exit, lone.out()).toBe(1);
  });

  it('two run jobs are running at once, and their release records say they co-ran', async () => {
    const sb = await setup();
    const a = start(sb, ['run', '--label', 'a', '--', ...block(sb, 'a')]);
    const b = start(sb, ['run', '--label', 'b', '--', ...block(sb, 'b')]);
    await sb.release.connected('a', a);
    await sb.release.connected('b', b);

    const st = status(sb);
    expect(st.running.map((r) => r.unit.key.label).sort()).toEqual(['a', 'b']);
    expect(st.running.map((r) => r.origin)).toEqual(['run', 'run']);
    for (const r of st.running) expect(r.jobId).toMatch(/^[0-9a-f]{8}$/);
    expect(st.waiting).toEqual([]);

    sb.release.release('a');
    sb.release.release('b');
    expect(await a.exit, a.out()).toBe(0);
    expect(await b.exit, b.out()).toBe(0);

    const releases = await logged(sb, 'release', 2);
    expect(releases.map((r) => r.coRan)).toEqual([true, true]);
    expect(releases.flatMap((r) => r.coRanWith.map((k) => k.label)).sort()).toEqual(['a', 'b']);
  });

  it('a run job waits with a holds reason until the job holding the resource ends', async () => {
    const sb = await setup();
    const hold = ['--holds', 'port:4173'];
    const a = start(sb, ['run', '--label', 'a', ...hold, '--', ...block(sb, 'a')]);
    await sb.release.connected('a', a);
    const b = start(sb, ['run', '--label', 'b', ...hold, '--', ...block(sb, 'b')]);
    await shows(b, 'stdout', /^\[chreode\] b: waiting for port:4173, held by a in /m);

    const st = status(sb);
    expect(st.running.map((r) => r.unit.key.label)).toEqual(['a']);
    expect(st.waiting).toHaveLength(1);
    expect(st.waiting[0]).toMatchObject({
      origin: 'run',
      unit: { key: { label: 'b' }, holds: ['port:4173'] },
      reason: { kind: 'holds', resource: 'port:4173', heldBy: { label: 'a' } }
    });

    sb.release.release('a');
    expect(await a.exit, a.out()).toBe(0);
    await sb.release.connected('b', b);
    sb.release.release('b');
    expect(await b.exit, b.out()).toBe(0);

    const releases = await logged(sb, 'release', 2);
    expect(releases.map((r) => r.coRan)).toEqual([false, false]);
  });

  it('a job outlives its killed watcher, and wait returns its output and exit code', async () => {
    const sb = await setup();
    const w = start(sb, ['run', '--label', 'w', '--', ...block(sb, 'w')]);
    const [, id] = await shows(w, 'stderr', /^\[chreode\] job ([0-9a-f]{8}) submitted; /m);
    await sb.release.connected('w', w);
    w.child.kill('SIGKILL');
    await w.exit;

    sb.release.release('w', 3);
    const result = cli(sb, ['wait', id!]);
    expect(result.status, result.out).toBe(3);
    expect(result.stdout).toMatch(/^blocked w$/m);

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
    const sb = await setup();
    const hold = ['--holds', 'port:4173'];
    const a = start(sb, ['run', '--label', 'a', ...hold, '--', ...block(sb, 'a')]);
    await sb.release.connected('a', a);
    const b = start(sb, ['run', '--label', 'b', ...hold, '--', 'node', TOUCH, sb.path('touched')]);
    const [, id] = await shows(b, 'stderr', /^\[chreode\] job ([0-9a-f]{8}) submitted; /m);
    await shows(b, 'stdout', /^\[chreode\] b: waiting for port:4173, held by a in /m);

    const cancelled = cli(sb, ['cancel', id!]);
    expect(cancelled.status, cancelled.out).toBe(0);
    expect(cancelled.out).toContain('cancelled');
    expect(await b.exit, b.out()).toBe(130);

    const record = cli(sb, ['wait', id!, '--json']);
    expect(record.status, record.out).toBe(130);
    expect(JSON.parse(record.stdout) as JobRecord).toMatchObject({
      id,
      state: 'cancelled',
      exitCode: 130
    });
    expect(existsSync(sb.path('touched'))).toBe(false);

    sb.release.release('a');
    expect(await a.exit, a.out()).toBe(0);
  });

  it('--wait 1s on a blocked job exits 75 with the pending message', async () => {
    const sb = await setup();
    const hold = ['--holds', 'port:4173'];
    const a = start(sb, ['run', '--label', 'a', ...hold, '--', ...block(sb, 'a')]);
    await sb.release.connected('a', a);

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

    const cancelled = cli(sb, ['cancel', id]);
    expect(cancelled.status, cancelled.out).toBe(0);
    sb.release.release('a');
    expect(await a.exit, a.out()).toBe(0);
  });

  it('CHREODE_NO_SCHEDULER=1 runs the command in its own process under the lock', async () => {
    const sb = await setup();
    const r = cli(sb, ['run', '--', 'node', TOUCH, sb.path('touched')], {
      CHREODE_NO_SCHEDULER: '1',
      // proper-lockfile holds the lock on `leader.lock` as the directory `leader.lock.lock`.
      LOCK_PROBE: join(sb.sched, 'leader.lock.lock')
    });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('submitted');
    const touched = JSON.parse(readFileSync(sb.path('touched'), 'utf8')) as {
      ppid: number;
      lock: boolean;
    };
    expect(touched.ppid).toBe(r.pid);
    expect(touched.lock).toBe(true);
    expect(existsSync(join(sb.sched, 'jobs'))).toBe(false);
    expect(existsSync(join(sb.sched, 'sock'))).toBe(false);
    expect(existsSync(join(sb.sched, 'log'))).toBe(false);
    expect(existsSync(join(sb.sched, 'daemon.log'))).toBe(false);
  });

  it('scheduler report counts the units of two run jobs', async () => {
    const sb = await setup();
    const one = cli(sb, ['run', '--', 'node', TOUCH, sb.path('one')]);
    expect(one.status, one.out).toBe(0);
    const two = cli(sb, ['run', '--', 'node', TOUCH, sb.path('two')]);
    expect(two.status, two.out).toBe(0);
    await logged(sb, 'release', 2);

    const r = cli(sb, ['scheduler', 'report', '--json']);
    expect(r.status, r.out).toBe(0);
    expect((JSON.parse(r.stdout) as { units: number }).units).toBeGreaterThan(0);
  });
});

describe('chreode scheduler, end to end: check', { timeout: 60_000 }, () => {
  it('a step that fails in company is rerun alone, passes, and leaves a flake event', async () => {
    const sb = await setup(`node "$FIXTURES/once.mjs" "$MARKER"`);
    const company = start(sb, ['run', '--label', 'company', '--', ...block(sb, 'company')]);
    await sb.release.connected('company', company);

    const check = start(sb, ['check', '--json'], { MARKER: sb.path('marker') });
    await shows(
      check,
      'stderr',
      /^\[chreode\] unit failed while other work was running; rerunning it alone$/m
    );
    sb.release.release('company');
    expect(await company.exit, company.out()).toBe(0);
    expect(await check.exit, check.out()).toBe(0);
    expect(check.text('stderr')).toMatch(/^\[chreode\] unit passed alone: recorded as a flake$/m);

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

  it('a second check finds the check note and has nothing to do', async () => {
    const sb = await setup();
    const first = cli(sb, ['check', '--json']);
    expect(first.status, first.out).toBe(0);
    expect((JSON.parse(first.stdout) as RunReport).steps.map((s) => s.label)).toEqual(['unit']);
    expect(ran(sb)).toEqual(['unit']);
    expect(checkNote(sb)).toBe('unit');

    const second = cli(sb, ['check', '--json']);
    expect(second.status, second.out).toBe(0);
    expect(JSON.parse(second.stdout) as RunReport).toEqual({ exitCode: 0, steps: [] });
    expect(ran(sb)).toEqual(['unit']);
  });

  it('the same check started twice at once joins the first job', async () => {
    const sb = await setup('echo unit >> "$RAN_LOG" && node "$FIXTURES/block.mjs" "$RELEASE" unit');
    const first = start(sb, ['check']);
    const [, id] = await shows(first, 'stderr', /^\[chreode\] job ([0-9a-f]{8}) submitted; /m);
    await sb.release.connected('unit', first);

    const second = start(sb, ['check']);
    const [, joined] = await shows(
      second,
      'stderr',
      /^\[chreode\] joined job ([0-9a-f]{8}), already (queued|running)$/m
    );
    expect(joined).toBe(id);

    sb.release.release('unit');
    expect(await first.exit, first.out()).toBe(0);
    expect(await second.exit, second.out()).toBe(0);
    expect(ran(sb)).toEqual(['unit']);
    expect(allJobs(sb).map((j) => j.id)).toEqual([id]);
  });

  it('a step that runs chreode run inside its grant adds no second request', async () => {
    const sb = await setup('node "$CHREODE_CLI" run -- node "$FIXTURES/touch.mjs" "$TOUCHED"');
    const r = cli(sb, ['check'], { TOUCHED: sb.path('touched') });
    expect(r.status, r.out).toBe(0);
    expect(existsSync(sb.path('touched'))).toBe(true);

    const enqueued = ofType(logRecords(sb), 'enqueue');
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.request.origin).toBe('check');
    expect(enqueued[0]!.request.units.map((u) => u.key.label)).toEqual(['unit']);
    expect(allJobs(sb).map((j) => j.kind)).toEqual(['check']);
  });
});

describe('chreode scheduler, end to end: hook and install', { timeout: 60_000 }, () => {
  it('hook denies a mediated command and says nothing for an unmediated one', async () => {
    const sb = await setup();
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

  it('hook answers SessionStart with context naming the mediated command and its replacement', async () => {
    const sb = await setup();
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

  it('install --no-protect wraps the mediated script, installs three hooks, and is idempotent', async () => {
    const sb = await setup();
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
      '[chreode] install: wrap-scripts ok, hook install ok, record skipped, protect skipped'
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

describe('chreode scheduler, end to end: the gate', { timeout: 60_000 }, () => {
  it('a gated vitest run is a direct unit, and its telemetry reaches the log', async () => {
    const sb = await setup();
    const run = startVitest(sb, 'test/fixtures/scheduler/gated/vitest.config.ts', {
      RELEASE_NAME: 'gated',
      GATED_CACHE_DIR: sb.path('vite-cache')
    });
    await sb.release.connected('gated', run);

    const st = status(sb);
    expect(st.running).toHaveLength(1);
    expect(st.running[0]).toMatchObject({
      origin: 'direct',
      jobId: null,
      unit: { key: { label: 'gated' }, holds: [] }
    });

    sb.release.release('gated');
    expect(await run.exit, run.out()).toBe(0);

    const [telemetry] = await logged(sb, 'telemetry', 1);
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
