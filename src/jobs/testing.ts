import path from 'node:path';
import { Writable } from 'node:stream';
import type { JobRecord, JobSpec } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';

export interface MemoryFs {
  fs: JobsDeps['fs'];
  files: Map<string, Buffer>;
  dirs: Set<string>;
  /** One entry per call that changes a file: 'write <path>', 'rename <from> <to>', 'rm <path>'. */
  log: string[];
  /** The next call of `op` on a path ending in `pathEnd` throws `error`. */
  failNext(
    op: 'mkdirSync' | 'writeFileSync' | 'renameSync' | 'openSync',
    pathEnd: string,
    error: Error
  ): void;
}

function fsError(code: string, syscall: string, p: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${syscall} '${p}'`), { code, syscall, path: p });
}

export function memoryFs(): MemoryFs {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>(['/']);
  const log: string[] = [];
  const failures: { op: string; pathEnd: string; error: Error }[] = [];
  const fds = new Map<number, string>();
  let nextFd = 100;

  const check = (op: string, p: string) => {
    const i = failures.findIndex((f) => f.op === op && p.endsWith(f.pathEnd));
    if (i >= 0) throw failures.splice(i, 1)[0].error;
  };
  const needParent = (op: string, p: string) => {
    if (!dirs.has(path.dirname(p))) throw fsError('ENOENT', op, p);
  };
  const toBuffer = (data: unknown): Buffer =>
    Buffer.isBuffer(data) ? data : Buffer.from(String(data));

  const fs = {
    mkdirSync(p: string, options?: { recursive?: boolean }) {
      check('mkdirSync', p);
      if (options?.recursive) {
        for (let d = p; d !== path.dirname(d); d = path.dirname(d)) dirs.add(d);
        return undefined;
      }
      if (dirs.has(p) || files.has(p)) throw fsError('EEXIST', 'mkdir', p);
      needParent('mkdir', p);
      dirs.add(p);
      return undefined;
    },
    readFileSync(p: string, options?: unknown) {
      const data = files.get(p);
      if (!data) throw fsError('ENOENT', 'open', p);
      const enc =
        typeof options === 'string' ? options : (options as { encoding?: string })?.encoding;
      return enc ? data.toString(enc as BufferEncoding) : Buffer.from(data);
    },
    writeFileSync(p: string, data: unknown, options?: unknown) {
      check('writeFileSync', p);
      needParent('open', p);
      const flag = (options as { flag?: string } | undefined)?.flag;
      const next = toBuffer(data);
      files.set(p, flag === 'a' && files.has(p) ? Buffer.concat([files.get(p)!, next]) : next);
      log.push(`write ${p}`);
    },
    renameSync(from: string, to: string) {
      check('renameSync', from);
      const data = files.get(from);
      if (!data) throw fsError('ENOENT', 'rename', from);
      needParent('rename', to);
      files.delete(from);
      files.set(to, data);
      log.push(`rename ${from} ${to}`);
    },
    readdirSync(p: string) {
      if (!dirs.has(p)) throw fsError('ENOENT', 'scandir', p);
      const names = new Set<string>();
      for (const entry of [...files.keys(), ...dirs]) {
        if (entry !== p && path.dirname(entry) === p) names.add(path.basename(entry));
      }
      return [...names].sort();
    },
    rmSync(p: string, options?: { recursive?: boolean; force?: boolean }) {
      const isDir = dirs.has(p);
      if (!isDir && !files.has(p)) {
        if (options?.force) return;
        throw fsError('ENOENT', 'rm', p);
      }
      log.push(`rm ${p}`);
      files.delete(p);
      if (!isDir) return;
      const prefix = p.endsWith('/') ? p : `${p}/`;
      for (const f of [...files.keys()]) if (f.startsWith(prefix)) files.delete(f);
      for (const d of [...dirs]) if (d === p || d.startsWith(prefix)) dirs.delete(d);
    },
    openSync(p: string, flags?: unknown) {
      check('openSync', p);
      if (!files.has(p)) {
        if (typeof flags === 'string' && flags.startsWith('r')) throw fsError('ENOENT', 'open', p);
        needParent('open', p);
        files.set(p, Buffer.alloc(0));
      }
      const fd = nextFd++;
      fds.set(fd, p);
      return fd;
    },
    closeSync(fd: number) {
      fds.delete(fd);
    },
    statSync(p: string) {
      const data = files.get(p);
      if (data) return { size: data.length, isFile: () => true, isDirectory: () => false };
      if (dirs.has(p)) return { size: 0, isFile: () => false, isDirectory: () => true };
      throw fsError('ENOENT', 'stat', p);
    },
    readSync(
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null
    ): number {
      const p = fds.get(fd);
      const data = p === undefined ? undefined : files.get(p);
      if (!data) throw fsError('EBADF', 'read', String(fd));
      const from = position ?? 0;
      const chunk = data.subarray(from, from + length);
      chunk.copy(buffer, offset);
      return chunk.length;
    }
  };

  return {
    fs: fs as unknown as JobsDeps['fs'],
    files,
    dirs,
    log,
    failNext(op, pathEnd, error) {
      failures.push({ op, pathEnd, error });
    }
  };
}

export interface Harness {
  deps: JobsDeps;
  mem: MemoryFs;
  clock: { t: number };
  ids: string[];
  spawned: { id: string; spec: JobSpec; outputFd: number; pid: number }[];
  alive: Set<number>;
  /** The start time the default startOf gives for each pid; a pid not here gives null. */
  starts: Map<number, number>;
  /** The pid of each call of the default startOf, in order. */
  startCalls: number[];
  killed: { pid: number; signal: NodeJS.Signals }[];
  lock: { paths: string[]; held: boolean };
  sigterm: { fire(): void; listeners(): number };
  /** What git says of the worktree, for the runner's polls. */
  git: { head: string | Error; status: string | Error; calls: string[] };
  /** The timers of `every`: `fire` advances the clock by their period and calls each once. */
  timers: { fire(): void; count(): number };
  /**
   * Writes a job directory with this record, an empty output.log and, when given, runner.pid
   * and runner.start.
   */
  put(over: Partial<JobRecord> & { id: string }, pidFile?: string, startFile?: string): JobRecord;
  /** Appends bytes to the job's output.log. */
  append(id: string, data: string | Buffer): void;
}

export function record(over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'aaaaaaaa',
    kind: 'signoff',
    cwd: '/repo',
    argv: [],
    head: 'abc',
    state: 'queued',
    createdAt: 1_000_000,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    runnerPid: null,
    waitingFor: null,
    steps: [],
    testing: null,
    ...over
  };
}

export function sink(): NodeJS.WritableStream & { text(): string } {
  const chunks: Buffer[] = [];
  const out = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    }
  });
  return Object.assign(out, { text: () => Buffer.concat(chunks).toString('utf8') });
}

export function harness(over: Partial<JobsDeps> = {}): Harness {
  const mem = memoryFs();
  const clock = { t: 1_000_000 };
  const ids: string[] = [];
  const spawned: Harness['spawned'] = [];
  const alive = new Set<number>();
  const starts = new Map<number, number>();
  const startCalls: number[] = [];
  const killed: Harness['killed'] = [];
  const lock: Harness['lock'] = { paths: [], held: false };
  const listeners = new Set<() => void>();
  const git: Harness['git'] = { head: 'a'.repeat(40), status: '', calls: [] };
  const timers = new Set<{ ms: number; fn: () => void }>();
  let nextPid = 4001;

  const deps: JobsDeps = {
    paths: () => ({
      dir: '/s',
      socket: '/s/sock',
      logDir: '/s/log',
      telemetryDir: '/s/telemetry',
      jobsDir: '/s/jobs',
      policyFile: '/s/policy.json',
      daemonLog: '/s/daemon.log',
      leaderLock: '/s/leader.lock',
      schedulerEnabled: true,
      idleExit: true
    }),
    fs: mem.fs,
    spawnRunner: (id, spec, outputFd) => {
      const pid = nextPid++;
      spawned.push({ id, spec, outputFd, pid });
      alive.add(pid);
      return pid;
    },
    lock: (p) => ({
      acquire: async () => {
        lock.paths.push(p);
        lock.held = true;
        return async () => {
          lock.held = false;
        };
      }
    }),
    pidAlive: (pid) => alive.has(pid),
    startOf: (pid) => {
      startCalls.push(pid);
      return starts.get(pid) ?? null;
    },
    kill: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGKILL') alive.delete(pid);
    },
    onSigterm: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    git: (cwd, args) => {
      git.calls.push(`${cwd}: ${args.join(' ')}`);
      const answer = args.includes('rev-parse') ? git.head : git.status;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    every: (ms, fn) => {
      const timer = { ms, fn };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    newId: () => {
      const id = ids.shift();
      if (id === undefined) throw new Error('harness: no ids left');
      return id;
    },
    ...over
  };

  const dirOf = (id: string) => path.join(deps.paths().jobsDir, id);

  return {
    deps,
    mem,
    clock,
    ids,
    spawned,
    alive,
    starts,
    startCalls,
    killed,
    lock,
    sigterm: {
      fire: () => {
        for (const fn of [...listeners]) fn();
      },
      listeners: () => listeners.size
    },
    git,
    timers: {
      fire: () => {
        for (const { ms, fn } of [...timers]) {
          clock.t += ms;
          fn();
        }
      },
      count: () => timers.size
    },
    put(o, pidFile, startFile) {
      const rec = record(o);
      const dir = dirOf(rec.id);
      mem.dirs.add(dir);
      for (let d = path.dirname(dir); d !== path.dirname(d); d = path.dirname(d)) mem.dirs.add(d);
      mem.files.set(path.join(dir, 'job.json'), Buffer.from(JSON.stringify(rec)));
      mem.files.set(path.join(dir, 'output.log'), Buffer.alloc(0));
      if (pidFile !== undefined) mem.files.set(path.join(dir, 'runner.pid'), Buffer.from(pidFile));
      if (startFile !== undefined) {
        mem.files.set(path.join(dir, 'runner.start'), Buffer.from(startFile));
      }
      return rec;
    },
    append(id, data) {
      const file = path.join(dirOf(id), 'output.log');
      const next = Buffer.isBuffer(data) ? data : Buffer.from(data);
      mem.files.set(file, Buffer.concat([mem.files.get(file) ?? Buffer.alloc(0), next]));
    }
  };
}
