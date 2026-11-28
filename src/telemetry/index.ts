import type { TelemetryRecord } from '../scheduler/contract/index.js';

export function appendTelemetry(_record: TelemetryRecord, _env?: NodeJS.ProcessEnv): void {
  throw new Error('not implemented: appendTelemetry');
}

export function readTelemetry(_path: string): TelemetryRecord[] {
  throw new Error('not implemented: readTelemetry');
}
