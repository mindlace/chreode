import type { UnitEstimate } from './history.js';
import type { WaitReason } from './protocol.js';
import type { MachineSample, TreeSample } from './probe.js';
import type { Origin, UnitSpec } from './units.js';

export interface MachineInfo {
  platform: NodeJS.Platform;
  cores: number;
  totalMemBytes: number;
}

export interface RunningUnit {
  grantId: string;
  unit: UnitSpec;
  origin: Origin;
  grantedAt: number;
  exclusive: boolean;
  estimate: UnitEstimate | null;
  tree: TreeSample | null;
  /** The cores it used between its last two samples; null before the first. */
  liveCores?: number | null;
}

export interface WaitingUnit {
  id: string;
  unit: UnitSpec;
  origin: Origin;
  enqueuedAt: number;
  wantedAt: number;
  estimate: UnitEstimate | null;
}

export interface PolicyInput {
  now: number;
  machine: MachineInfo;
  sample: MachineSample | null;
  previousSample: MachineSample | null;
  running: RunningUnit[];
  waiting: WaitingUnit[];
  lastAdmissionAt: number | null;
  /**
   * Cores used by work outside the running units; 0 when the machine's CPU use is not measured.
   * Null is not known yet; absent is a log from before it was recorded.
   */
  outsideCores?: number | null;
  params: Record<string, number>;
}

export interface PolicyDecision {
  admit: string | null;
  braked: string[];
  reasons: Record<string, WaitReason>;
  recheckInMs: number;
  /** The policy waits on purpose, so the stall rule does not count this time. */
  deliberate?: boolean;
  /** The cores the admitted unit may use. */
  cores?: number | null;
}

export interface Policy {
  name: string;
  version: number;
  defaults: Record<string, number>;
  decide(input: PolicyInput): PolicyDecision;
}
