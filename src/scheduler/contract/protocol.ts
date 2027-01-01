import type { MachineSample } from './probe.js';
import type { Origin, RequestSpec, UnitSpec } from './units.js';

export const PROTOCOL = 1;

/** The wait reasons added since the first release that this version knows; its hello names them. */
export const KNOWN_REASONS: readonly string[] = ['no-cores'];

export type ClientMessage =
  | {
      type: 'hello';
      protocol: number;
      chreodeVersion: string;
      pid: number;
      /** The later wait reasons the client knows. A client that names none is sent none. */
      knows?: readonly string[];
    }
  | { type: 'enqueue'; request: RequestSpec }
  | {
      type: 'want';
      requestId: string;
      unitIndex: number;
      attempt: number;
      exclusive: boolean;
      holderPid: number | null;
    }
  | { type: 'started'; grantId: string; rootPid: number; pgid: number | null }
  | { type: 'release'; grantId: string; outcome: UnitOutcome }
  | { type: 'cancel'; requestId: string }
  | { type: 'status' };

export type SchedulerMessage =
  | { type: 'welcome'; protocol: number; chreodeVersion: string; schedulerPid: number }
  | { type: 'retiring' }
  | { type: 'queued'; requestId: string; ahead: number; reason: WaitReason }
  | {
      type: 'grant';
      grantId: string;
      requestId: string;
      unitIndex: number;
      attempt: number;
      telemetryPath: string;
      /** The cores the unit may use; advice, which nothing enforces. */
      cores?: number;
    }
  | { type: 'released'; grantId: string; coRan: boolean }
  /** Memory has run out: stop the unit, release it as `requeued`, and ask for it again. Sent
   *  only for a request that says `mayRequeue`. */
  | { type: 'requeue'; grantId: string }
  | { type: 'status'; status: SchedulerStatus }
  | {
      type: 'error';
      code: 'bad-message' | 'unknown-request' | 'unknown-grant' | 'protocol';
      message: string;
    };

export interface UnitOutcome {
  state: 'passed' | 'failed' | 'timed-out' | 'interrupted' | 'abandoned' | 'exited' | 'requeued';
  exitCode: number | null;
  durationMs: number;
}

export type WaitReason =
  | { kind: 'ahead'; units: number }
  | { kind: 'no-room'; neededBytes: number; freeBytes: number }
  | { kind: 'no-cores'; neededCores: number; freeCores: number }
  | { kind: 'ceiling'; running: number; max: number }
  | { kind: 'exclusive'; role: 'self' | 'other'; running: number }
  | { kind: 'brake'; signals: string[] }
  | { kind: 'settling'; ms: number };

export interface SchedulerStatus {
  schedulerPid: number;
  chreodeVersion: string;
  policy: string;
  braked: string[];
  sample: MachineSample | null;
  running: {
    grantId: string;
    unit: UnitSpec;
    origin: Origin;
    jobId: string | null;
    grantedAt: number;
    footprintBytes: number | null;
  }[];
  waiting: {
    requestId: string;
    unit: UnitSpec;
    origin: Origin;
    jobId: string | null;
    enqueuedAt: number;
    reason: WaitReason;
  }[];
}
