import { JobRefused } from './index.js';
import type {
  History,
  JobRecord,
  JobsApi,
  LogRecord,
  LogWriter,
  MachineSample,
  Policy,
  PolicyDecision,
  PolicyInput,
  Probe,
  Session,
  SessionMode,
  TreeSample,
  UnitEstimate,
  UnitKey,
  UnitOutcome
} from './index.js';

const idle: MachineSample = {
  at: 0,
  loadAvg1: 0,
  pressureLevel: 1,
  swapUsedBytes: null,
  swapOutPages: null,
  compressorBytes: null,
  freeBytes: 0,
  kernelCpuMs: null,
  kernelCores: null
};

/** The next scripted item, repeating the last one; `fallback` when none is scripted. */
function sequence<T>(items: readonly T[] | undefined, fallback: T): () => T {
  let next = 0;
  return () => {
    if (items === undefined || items.length === 0) return fallback;
    const item = items[Math.min(next, items.length - 1)] as T;
    next += 1;
    return item;
  };
}

export function fakeProbe(script: { machine?: MachineSample[]; trees?: TreeSample[][] }): Probe {
  const nextMachine = sequence(script.machine, idle);
  const nextTrees = sequence(script.trees, []);
  return {
    machine: () => Promise.resolve(nextMachine()),
    trees: () => Promise.resolve(nextTrees())
  };
}

export function fakePolicy(decide: (input: PolicyInput) => Partial<PolicyDecision>): Policy {
  return {
    name: 'fake',
    version: 1,
    defaults: {},
    decide: (input) => ({
      admit: null,
      braked: [],
      reasons: {},
      recheckInMs: 5000,
      ...decide(input)
    })
  };
}

export function memoryLog(): LogWriter & { records: LogRecord[] } {
  const records: LogRecord[] = [];
  return {
    records,
    append: (record) => {
      records.push(record);
    },
    close: () => Promise.resolve()
  };
}

export function keyOf(key: UnitKey): string {
  return `${key.repo} ${key.label} ${key.variant}`;
}

export function fakeHistory(
  estimates: Record<string, UnitEstimate>
): History & { observed: LogRecord[] } {
  const observed: LogRecord[] = [];
  return {
    observed,
    estimate: (key) => estimates[keyOf(key)] ?? null,
    observe: (record) => {
      observed.push(record);
    }
  };
}

export interface FakeSession extends Session {
  acquired: { unitIndex: number; attempt: 1 | 2; exclusive: boolean; maxWaitMs: number | null }[];
  started: { grantId: string; rootPid: number; pgid: number | null }[];
  released: { grantId: string; outcome: UnitOutcome }[];
  closed: boolean;
}

export interface FakeSessionOptions {
  mode?: SessionMode;
  coRan?: boolean[];
  env?: Record<string, string>;
  rejectAcquire?: { at: number; error: Error };
  onWait?: (text: string | null) => void;
  waits?: string[];
}

/** A session that grants every acquire at once and records what was asked of it. */
export function fakeSession(opts: FakeSessionOptions = {}): FakeSession {
  let releases = 0;
  let acquires = 0;
  let grants = 0;
  const session: FakeSession = {
    mode: opts.mode ?? 'scheduled',
    acquired: [],
    started: [],
    released: [],
    closed: false,
    acquire: (unitIndex, acquireOpts) => {
      const at = acquires;
      acquires += 1;
      session.acquired.push({
        unitIndex,
        attempt: acquireOpts?.attempt ?? 1,
        exclusive: acquireOpts?.exclusive ?? false,
        maxWaitMs: acquireOpts?.maxWaitMs ?? null
      });
      if (opts.rejectAcquire !== undefined && opts.rejectAcquire.at === at) {
        return Promise.reject(opts.rejectAcquire.error);
      }
      for (const text of opts.waits ?? []) opts.onWait?.(text);
      if (opts.waits !== undefined && opts.waits.length > 0) opts.onWait?.(null);
      grants += 1;
      const id = `g${grants}`;
      return Promise.resolve({
        id,
        env: { ...opts.env },
        started: (rootPid, pgid) => {
          session.started.push({ grantId: id, rootPid, pgid });
        },
        onRequeue: () => {},
        release: (outcome) => {
          session.released.push({ grantId: id, outcome });
          const coRan = opts.coRan?.[releases] ?? false;
          releases += 1;
          return Promise.resolve({ coRan });
        }
      });
    },
    close: () => {
      session.closed = true;
      return Promise.resolve();
    }
  };
  return session;
}

const isActive = (job: JobRecord): boolean => job.state === 'queued' || job.state === 'running';

/** An in-memory job store: a signoff or check joins or blocks as S14 says; `finish` ends a job. */
export function memoryJobs(
  opts: { failSubmit?: Error } = {}
): JobsApi & { finish(id: string, patch: Partial<JobRecord>): void } {
  const records: JobRecord[] = [];
  const watchers = new Map<string, ((record: JobRecord) => void)[]>();

  const find = (id: string): JobRecord => {
    const record = records.find((r) => r.id === id);
    if (record === undefined) throw new Error(`no such job: ${id}`);
    return record;
  };
  const copy = (record: JobRecord): JobRecord => structuredClone(record);
  const settle = (record: JobRecord): void => {
    const waiting = watchers.get(record.id) ?? [];
    watchers.delete(record.id);
    for (const resolve of waiting) resolve(copy(record));
  };

  return {
    submitJob: (spec) => {
      if (opts.failSubmit !== undefined) return Promise.reject(opts.failSubmit);
      if (spec.kind !== 'run') {
        const active = records.find((r) => r.kind !== 'run' && r.cwd === spec.cwd && isActive(r));
        if (active !== undefined) {
          const same =
            active.kind === spec.kind &&
            active.head === spec.head &&
            active.argv.length === spec.argv.length &&
            active.argv.every((arg, i) => arg === spec.argv[i]);
          if (same) return Promise.resolve({ job: copy(active), joined: true });
          return Promise.reject(
            new JobRefused(`job ${active.id} (${active.kind}) is already active in ${spec.cwd}`)
          );
        }
      }
      const record: JobRecord = {
        id: String(records.length + 1).padStart(8, '0'),
        kind: spec.kind,
        cwd: spec.cwd,
        argv: [...spec.argv],
        head: spec.head,
        state: 'running',
        createdAt: 0,
        startedAt: 0,
        finishedAt: null,
        exitCode: null,
        runnerPid: null,
        waitingFor: null,
        steps: []
      };
      records.push(record);
      return Promise.resolve({ job: copy(record), joined: false });
    },
    watchJob: (id, watchOpts) => {
      let record: JobRecord;
      try {
        record = find(id);
      } catch (err) {
        return Promise.reject(err as Error);
      }
      if (watchOpts.waitMs !== null || !isActive(record)) return Promise.resolve(copy(record));
      const signal = watchOpts.signal;
      if (signal?.aborted === true) return Promise.resolve(copy(record));
      return new Promise((resolve) => {
        const watcher = (settled: JobRecord): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve(settled);
        };
        const onAbort = (): void => {
          const rest = (watchers.get(id) ?? []).filter((w) => w !== watcher);
          if (rest.length > 0) watchers.set(id, rest);
          else watchers.delete(id);
          resolve(copy(find(id)));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        watchers.set(id, [...(watchers.get(id) ?? []), watcher]);
      });
    },
    cancelJob: (id) => {
      let record: JobRecord;
      try {
        record = find(id);
      } catch (err) {
        return Promise.reject(err as Error);
      }
      if (isActive(record)) {
        record.state = 'cancelled';
        record.exitCode = 130;
        record.finishedAt = 0;
        settle(record);
      }
      return Promise.resolve(copy(record));
    },
    readJob: (id) => {
      const record = records.find((r) => r.id === id);
      return record === undefined ? null : copy(record);
    },
    listJobs: (listOpts) =>
      records
        .filter((r) => listOpts?.cwd === undefined || r.cwd === listOpts.cwd)
        .filter((r) => listOpts?.active !== true || isActive(r))
        .map(copy),
    finish: (id, patch) => {
      const record = find(id);
      Object.assign(record, patch);
      settle(record);
    }
  };
}
