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
import type { CpuReading, OutsideReading } from './cpu.js';
import type { Connection, DaemonDeps } from './types.js';

export type CoreDeps = Omit<DaemonDeps, 'loadHistory'>;

export interface ConnState {
  conn: Connection;
  clientPid: number | null; // null until hello
  open: boolean;
}

export interface PendingWant {
  unitIndex: number;
  attempt: number;
  exclusive: boolean;
  holderPid: number | null;
  wantedAt: number;
  reason: WaitReason | null; // the latest reason sent
}

export interface RequestEntry {
  spec: RequestSpec;
  conn: ConnState;
  enqueuedAt: number;
  want: PendingWant | null;
  grantId: string | null;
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
  lastCpu: CpuReading; // the last reading with a cpu time; none used at the grant
  coreRates: number[]; // one for each pair of readings
  liveCores: number | null; // the latest rate
  overlapped: Map<string, UnitKey>; // grant id to that grant's unit key
  record: Extract<LogRecord, { type: 'grant' }>;
}

/** The parts of a logged decision that tell the next one apart. */
export interface LoggedDecision {
  admit: string | null;
  braked: string[];
  ids: string[];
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
  outside: OutsideReading[]; // the newest few, oldest first
  grantsEnded: number; // grants ended, for the life of the core
  grantsEndedAtSample: number; // grantsEnded when the last machine sample was asked for
  braked: string[];
  lastAdmissionAt: number | null;
  idleSince: number | null;
  recheck: { cancel(): void } | null; // the admission step's one recheck timer
  lastDecision: LoggedDecision | null; // the decision last logged
  stallSince: number | null; // when the machine was first seen empty with a candidate waiting
  ticks: number; // ticks started, for the life of the core
  ticking: Promise<void> | null; // the tick in flight
  tickTimer: { cancel(): void } | null; // the timer for the next tick
}

export interface CoreCtx {
  state: CoreState;
  deps: CoreDeps;
  send(to: ConnState, message: SchedulerMessage): void; // never throws
  report(what: string, err: unknown): void; // deps.error(`${what}: ${message of err}`)
  afterChange(): void; // runs after every state change
}

export function waitingId(requestId: string, unitIndex: number, attempt: number): string {
  return `${requestId}:${unitIndex}:${attempt}`;
}

export function telemetryPath(paths: SchedulerPaths, grantId: string): string {
  return `${paths.telemetryDir}/${grantId}.jsonl`;
}
