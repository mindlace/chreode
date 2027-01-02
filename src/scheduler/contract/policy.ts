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
  /** The memory it had reached when it was stopped to free some; absent if it never was. */
  minBytes?: number;
  /** The cores it used between its last two samples; null until measured. */
  liveCores?: number | null;
  /** The worktree its request named; absent when it named none. */
  worktree?: string;
}

export interface WaitingUnit {
  id: string;
  unit: UnitSpec;
  origin: Origin;
  enqueuedAt: number;
  wantedAt: number;
  /** Only in logs from before 0.6: how long its request had waited on purpose for CPU. */
  busyWaitedMs?: number;
  /** The worktree its request named; absent when it named none. */
  worktree?: string;
  /** When memory first held it back, or another unit passed it for want of cores; null until then, absent in older logs. */
  noRoomSince?: number | null;
  estimate: UnitEstimate | null;
  /** The memory it had reached when it was stopped to free some; absent if it never was. */
  minBytes?: number;
}

export interface PolicyInput {
  now: number;
  machine: MachineInfo;
  sample: MachineSample | null;
  previousSample: MachineSample | null;
  /** When memory began to thrash, without a break since; absent in logs from before 0.6. */
  thrashingSince?: number | null;
  running: RunningUnit[];
  waiting: WaitingUnit[];
  lastAdmissionAt: number | null;
  /** Only in logs from before 0.6: cores used by work outside the running units. */
  outsideCores?: number | null;
  params: Record<string, number>;
}

export interface PolicyDecision {
  admit: string | null;
  braked: string[];
  reasons: Record<string, WaitReason>;
  recheckInMs: number;
  /** Only in logs from before 0.6: the first waiting unit waited on purpose for CPU. */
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
