import type { LogRecord } from './log.js';
import type { UnitKey } from './units.js';

export interface UnitEstimate {
  samples: number;
  peakBytes: number;
  durationMs: number;
  soloDurationMs: number | null;
  cpuCores: number | null;
  /** The median of the runs' near-peak cores. */
  peakCores?: number | null;
}

export interface History {
  estimate(key: UnitKey): UnitEstimate | null;
  observe(record: LogRecord): void;
}
