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
  /** The cores it used between its last two samples; null until measured. */
  liveCores?: number | null;
}

export interface WaitingUnit {
  id: string;
  unit: UnitSpec;
  origin: Origin;
  enqueuedAt: number;
  wantedAt: number;
  /**
   * The time the units of its request have waited on purpose so far, this one included; see
   * PolicyDecision.deliberate. Waiting behind other units does not count. Absent is an old log.
   */
  busyWaitedMs?: number;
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
   * Cores used by work outside the running units: the mean of the newest five readings of the last
   * 20 s. A reading is 0 when the machine's CPU use is not measured. Null when there is no reading
   * that new: before the first, and when none could be taken for 20 s. With no unit running, only
   * readings since the last one ended count, and it is null too when the newest is over 5 s old.
   * Absent is an old log.
   */
  outsideCores?: number | null;
  params: Record<string, number>;
}

export interface PolicyDecision {
  admit: string | null;
  braked: string[];
  reasons: Record<string, WaitReason>;
  recheckInMs: number;
  /**
   * The first waiting unit waits on purpose: the stall rule does not count this time, and the
   * unit's request adds it to its busyWaitedMs.
   */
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
