import type {
  History,
  LogRecord,
  LogWriter,
  MachineSample,
  Policy,
  PolicyDecision,
  PolicyInput,
  Probe,
  TreeSample,
  UnitEstimate,
  UnitKey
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
