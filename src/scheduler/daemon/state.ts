import type {
  History,
  LogRecord,
  MachineSample,
  RequestSpec,
  SchedulerMessage,
  SchedulerPaths,
  TreeRoot,
  TreeSample,
  UnitKey,
  UnitSpec,
  WaitReason
} from '../contract/index.js';
import type { OutsideReading } from './cpu.js';
import type { Connection, DaemonDeps } from './types.js';

export type CoreDeps = Omit<DaemonDeps, 'loadHistory'>;

export interface ConnState {
  conn: Connection;
  clientPid: number | null; // null until hello
  knows: readonly string[]; // the later wait reasons its hello named
  open: boolean;
}

export interface PendingWant {
  unitIndex: number;
  attempt: number;
  exclusive: boolean;
  holderPid: number | null;
  wantedAt: number;
  reason: WaitReason | null; // the latest reason
  told: WaitReason | null; // what the latest queued message said, in whole cores
}

export interface RequestEntry {
  spec: RequestSpec;
  conn: ConnState;
  enqueuedAt: number;
  want: PendingWant | null;
  grantId: string | null;
  busyWaitedMs: number; // time its units waited on purpose, up to busySince
  busySince: number | null; // when the wait on purpose going on now was last counted
  lastUnitReleased: boolean; // a grant for the highest index has ended
}

export interface GrantEntry {
  grantId: string;
  request: RequestEntry; // stays readable after the request is removed
  conn: ConnState;
  unitIndex: number;
  unit: UnitSpec;
  attempt: number;
  exclusive: boolean;
  grantedAt: number;
  holderPid: number | null;
  root: TreeRoot | null;
  tree: TreeSample | null;
  footprintBytes: number | null; // the latest measured footprint
  peakFootprintBytes: number | null;
  peakRssBytes: number | null;
  cpuMs: number | null;
  coreRates: number[]; // every measured sample's cores
  liveCores: number | null; // the latest measured cores
  overlapped: Map<string, UnitKey>; // grant id to that grant's unit key
  record: Extract<LogRecord, { type: 'grant' }>;
}

/** The parts of a logged decision that tell the next one apart. */
export interface LoggedDecision {
  admit: string | null;
  braked: string[];
  ids: string[];
}

/** The last machine reading: the next one's CPU use covers the time since. */
export interface MachineBaseline {
  at: number; // when the probe answered
  grantsEnded: number; // grants ended when the probe was asked
}

export interface CoreState {
  conns: Set<ConnState>;
  requests: RequestEntry[]; // arrival order
  grants: Map<string, GrantEntry>; // insertion order is grant order
  history: History | null; // null until ready
  retiring: boolean;
  stopped: boolean;
  sample: MachineSample | null;
  previousSample: MachineSample | null;
  outside: OutsideReading[]; // the newest few, oldest first; none from before the machine emptied
  grantsEnded: number; // grants ended, for the life of the core
  baseline: MachineBaseline;
  emptiedAt: number | null; // when the last held grant last ended
  emptied: boolean; // the last held grant ended, and the tick that follows is not set yet
  braked: string[];
  lastAdmissionAt: number | null;
  idleSince: number | null;
  recheck: { cancel(): void } | null; // the admission step's one recheck timer
  lastDecision: LoggedDecision | null; // the decision last logged
  stallSince: number | null; // when the machine was first seen empty with a candidate waiting
  ticks: number; // ticks started with a grant held, for the life of the core
  ticking: Promise<void> | null; // the tick in flight
  tickTimer: { cancel(): void; due: number } | null; // the timer for the next tick
}

export interface CoreCtx {
  state: CoreState;
  deps: CoreDeps;
  send(to: ConnState, message: SchedulerMessage): void; // never throws
  report(what: string, err: unknown): void; // deps.error(`${what}: ${message of err}`)
  afterChange(): void; // runs after every state change
}

/** The reason as a client can read it: one from before `no-cores` prints nothing for it. */
export function reasonFor(cs: ConnState, reason: WaitReason): WaitReason {
  if (reason.kind !== 'no-cores' || cs.knows.includes('no-cores')) return reason;
  return { kind: 'brake', signals: ['cpu'] };
}

export function waitingId(requestId: string, unitIndex: number, attempt: number): string {
  return `${requestId}:${unitIndex}:${attempt}`;
}

export function telemetryPath(paths: SchedulerPaths, grantId: string): string {
  return `${paths.telemetryDir}/${grantId}.jsonl`;
}
