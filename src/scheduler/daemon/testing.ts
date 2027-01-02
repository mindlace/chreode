import { fakeHistory, fakePolicy, fakeProbe, memoryLog } from '../contract/fakes.js';
import {
  KNOWN_REASONS,
  PROTOCOL,
  type History,
  type LogRecord,
  type LogWriter,
  type MachineSample,
  type Origin,
  type Policy,
  type Probe,
  type SchedulerMessage,
  type TelemetryRecord,
  type UnitEstimate,
  type UnitSpec
} from '../contract/index.js';
import { createCore } from './core.js';
import type { Core, DaemonDeps } from './types.js';

export interface TestClient {
  sent: SchedulerMessage[];
  closed: boolean; // the core called close()
  send(message: unknown): void;
  drop(): void; // the connection closes
  hello(pid?: number, knows?: unknown): void; // protocol PROTOCOL, pid default 100; knows is what this client sends
  enqueue(
    units?: Partial<UnitSpec>[],
    opts?: {
      requestId?: string;
      origin?: Origin;
      jobId?: string | null;
      worktree?: string;
      mayRequeue?: boolean;
    }
  ): string;
  want(
    requestId: string,
    unitIndex?: number,
    opts?: { attempt?: number; exclusive?: boolean; holderPid?: number | null }
  ): void;
  grants(): Extract<SchedulerMessage, { type: 'grant' }>[];
  take(): SchedulerMessage[]; // returns sent and empties it
}

export interface Harness {
  core: Core;
  log: LogWriter & { records: LogRecord[] };
  history: History & { observed: LogRecord[] };
  errors: string[];
  alive: Set<number>; // pidAlive answers from this
  telemetry: Map<string, TelemetryRecord[] | Error>; // readTelemetry answers from this; an Error is thrown
  removed: string[]; // every removeFile path
  now(): number;
  advance(ms: number): Promise<void>;
  client(): TestClient;
  records<T extends LogRecord['type']>(type: T): Extract<LogRecord, { type: T }>[];
}

interface Timer {
  due: number;
  fn: () => void;
  cancelled: boolean;
}

const sample: MachineSample = {
  at: 0,
  loadAvg1: 0,
  pressureLevel: 1,
  swapUsedBytes: null,
  swapOutPages: null,
  compressorBytes: null,
  freeBytes: 8 * 1024 ** 3,
  kernelCpuMs: null,
  kernelCores: null
};

/** Lets promise continuations that are already queued run, without any timed wait. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

export function harness(
  opts: {
    policy?: Policy;
    probe?: Probe;
    estimates?: Record<string, UnitEstimate>;
    params?: Record<string, number>;
    ready?: boolean;
    removeFile?: (path: string) => void;
  } = {}
): Harness {
  let clock = 1_000_000;
  let ids = 0;
  let requests = 0;
  let units = 0;
  const timers: Timer[] = [];
  const errors: string[] = [];
  const alive = new Set<number>();
  const telemetry = new Map<string, TelemetryRecord[] | Error>();
  const removed: string[] = [];
  const log = memoryLog();
  const history = fakeHistory(opts.estimates ?? {});

  const deps: Omit<DaemonDeps, 'loadHistory'> = {
    paths: {
      dir: '/sched',
      socket: '/sched/sock',
      logDir: '/sched/log',
      telemetryDir: '/sched/telemetry',
      jobsDir: '/sched/jobs',
      policyFile: '/sched/policy.json',
      daemonLog: '/sched/daemon.log',
      leaderLock: '/sched/leader.lock',
      schedulerEnabled: true,
      idleExit: true
    },
    machine: { platform: 'darwin', cores: 8, totalMemBytes: 12.8 * 1024 ** 3 },
    policy: opts.policy ?? fakePolicy((i) => ({ admit: i.waiting[0]?.id ?? null })),
    params: opts.params ?? {},
    probe: opts.probe ?? fakeProbe({ machine: [sample] }),
    log,
    readTelemetry: (path) => {
      const found = telemetry.get(path);
      if (found instanceof Error) throw found;
      return found ?? [];
    },
    removeFile: (path) => {
      removed.push(path);
      opts.removeFile?.(path);
    },
    pidAlive: (pid) => alive.has(pid),
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer: Timer = { due: clock + ms, fn, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        }
      };
    },
    newId: () => {
      ids += 1;
      return `g${ids}`;
    },
    chreodeVersion: '0.0.0-test',
    error: (m) => {
      errors.push(m);
    }
  };

  const core = createCore(deps);
  if (opts.ready !== false) core.ready(history);

  async function advance(ms: number): Promise<void> {
    const target = clock + ms;
    // What was asked before the clock moves is answered before it moves.
    await settle();
    for (;;) {
      let next: Timer | undefined;
      for (const t of timers) {
        if (!t.cancelled && t.due <= target && (next === undefined || t.due < next.due)) next = t;
      }
      if (next === undefined) break;
      next.cancelled = true;
      clock = Math.max(clock, next.due);
      next.fn();
      await settle();
    }
    clock = target;
    await settle();
  }

  function client(): TestClient {
    const sent: SchedulerMessage[] = [];
    let closed = false;
    const link = core.connect({
      send: (message) => {
        sent.push(message);
      },
      close: () => {
        closed = true;
      }
    });
    const c: TestClient = {
      sent,
      get closed() {
        return closed;
      },
      send: (message) => {
        link.receive(message);
      },
      drop: () => {
        link.closed();
      },
      hello: (pid = 100, knows = KNOWN_REASONS) => {
        link.receive({ type: 'hello', protocol: PROTOCOL, chreodeVersion: 'test', pid, knows });
      },
      enqueue: (specs = [{}], o = {}) => {
        requests += 1;
        const requestId = o.requestId ?? `r${requests}`;
        link.receive({
          type: 'enqueue',
          request: {
            requestId,
            origin: o.origin ?? 'run',
            jobId: o.jobId ?? null,
            ...(o.worktree === undefined ? {} : { worktree: o.worktree }),
            ...(o.mayRequeue === undefined ? {} : { mayRequeue: o.mayRequeue }),
            units: specs.map((spec) => {
              units += 1;
              return {
                key: { repo: 'r', label: `u${units}`, variant: '' },
                cwd: '/w',
                command: 'cmd',
                ...spec
              };
            })
          }
        });
        return requestId;
      },
      want: (requestId, unitIndex = 0, o = {}) => {
        link.receive({
          type: 'want',
          requestId,
          unitIndex,
          attempt: o.attempt ?? 1,
          exclusive: o.exclusive ?? false,
          holderPid: o.holderPid ?? null
        });
      },
      grants: () =>
        sent.filter((m): m is Extract<SchedulerMessage, { type: 'grant' }> => m.type === 'grant'),
      take: () => sent.splice(0, sent.length)
    };
    return c;
  }

  return {
    core,
    log,
    history,
    errors,
    alive,
    telemetry,
    removed,
    now: () => clock,
    advance,
    client,
    records: <T extends LogRecord['type']>(type: T) =>
      log.records.filter((r): r is Extract<LogRecord, { type: T }> => r.type === type)
  };
}
