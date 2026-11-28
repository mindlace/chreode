import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ENV, type TelemetryRecord } from '../scheduler/contract/index.js';

/** Append one record as a jsonl line to the file named by CHREODE_TELEMETRY. Telemetry must never
 *  affect a test run: unset means off, and every failure is swallowed silently. */
export function appendTelemetry(
  record: TelemetryRecord,
  env: NodeJS.ProcessEnv = process.env
): void {
  const path = env[ENV.telemetry];
  if (path === undefined || path === '') return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`);
  } catch {
    // Deliberately silent: no logging of any kind.
  }
}

function isTelemetryRecord(v: unknown): v is TelemetryRecord {
  if (typeof v !== 'object' || v === null) return false;
  const type = (v as { type?: unknown }).type;
  return type === 'file' || type === 'failure';
}

/** Never throws and never prints: any read failure yields an empty array. */
export function readTelemetry(path: string): TelemetryRecord[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    // Missing, unreadable or not a file: callers read between a step's end and its grant
    // release, so this must never throw or print.
    return [];
  }
  const records: TelemetryRecord[] = [];
  for (const line of text.split('\n')) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (isTelemetryRecord(parsed)) records.push(parsed);
    } catch {
      // Blank, interrupted or corrupt line: skip it.
    }
  }
  return records;
}
