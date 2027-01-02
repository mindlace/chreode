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
  noRoomSince: number | null; // when memory first held it back, or another unit passed it for want of cores
  reason: WaitReason | null; // the latest reason
  told: WaitReason | null; // what the latest queued message said, in round figures
  toldKind: WaitReason['kind'] | null; // the kind behind it, whatever the client could read
}

export interface RequestEntry {
  spec: RequestSpec;
  conn: ConnState;
  enqueuedAt: number;
  want: PendingWant | null;
  grantId: string | null;
  requeued: Map<number, number | null>; // the units asked to stop, with the memory each had reached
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
  stopping: boolean; // its client was asked to stop it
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
  thrashingSince: number | null; // the first of an unbroken run of samples that show thrashing
  criticalSince: number | null; // the same for critical pressure; starts again when a step is stopped
  braked: string[];
  lastAdmissionAt: number | null;
  idleSince: number | null;
  recheck: { cancel(): void } | null; // the admission step's one recheck timer
  lastDecision: LoggedDecision | null; // the decision last logged
  stallSince: number | null; // when the machine was first seen empty with a candidate waiting
  ticks: number; // ticks started with a grant held, for the life of the core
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
