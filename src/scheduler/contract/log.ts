import type { MachineInfo, PolicyDecision, PolicyInput } from './policy.js';
import type { MachineSample, TreeSample } from './probe.js';
import type { UnitOutcome } from './protocol.js';
import type { TelemetryRecord } from './telemetry.js';
import type { Origin, RequestSpec, UnitKey, UnitSpec } from './units.js';

export type LogRecord = { v: 1; at: number } & (
  | {
      type: 'scheduler-start';
      schedulerPid: number;
      chreodeVersion: string;
      policy: string;
      policyVersion: number;
      params: Record<string, number>;
      machine: MachineInfo;
    }
  | { type: 'scheduler-stop'; reason: 'idle' | 'retired' | 'signal' }
  | { type: 'enqueue'; request: RequestSpec; clientPid: number }
  | { type: 'decision'; input: PolicyInput; decision: PolicyDecision }
  | { type: 'forced'; unitId: string; rule: 'empty-machine' }
  | {
      type: 'grant';
      grantId: string;
      requestId: string;
      unitIndex: number;
      attempt: number;
      exclusive: boolean;
      unit: UnitSpec;
      origin: Origin;
      waitMs: number;
      alongside: string[];
      cores?: number;
    }
  | { type: 'sample'; sample: MachineSample; trees: TreeSample[] }
  | {
      type: 'release';
      grantId: string;
      outcome: UnitOutcome;
      coRan: boolean;
      coRanWith: UnitKey[];
      peakFootprintBytes: number | null;
      peakRssBytes: number | null;
      cpuMs: number | null;
      /** The cores it stayed at or under for nine tenths of its samples. */
      peakCores?: number | null;
    }
  /** The unit was asked to stop because memory had run out. */
  | { type: 'requeue'; grantId: string; footprintBytes: number | null }
  | { type: 'telemetry'; grantId: string; records: TelemetryRecord[] }
  | { type: 'cancel'; requestId: string; cause: 'client' | 'disconnect' }
);

export interface LogWriter {
  append(record: LogRecord): void;
  close(): Promise<void>;
}
