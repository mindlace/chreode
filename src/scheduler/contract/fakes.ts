import type {
  History,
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
