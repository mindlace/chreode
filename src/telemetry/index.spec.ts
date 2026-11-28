import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelemetryRecord } from '../scheduler/contract/index.js';
import { appendTelemetry, readTelemetry } from './index.js';

const r1: TelemetryRecord = {
  type: 'file',
  runner: 'vitest',
  project: 'unit',
  file: 'src/a.spec.ts',
  durationMs: 12,
  tests: 3,
  failed: 1,
  retried: 0
};
const r2: TelemetryRecord = {
  type: 'failure',
  event: {
    kind: 'unit',
    runner: 'vitest',
    project: 'unit',
    file: 'src/a.spec.ts',
    title: 'a › b',
    firstAttemptError: 'boom',
    at: '2026-11-28T00:00:00.000Z'
  }
};

let tmp: string;
let stderr: ReturnType<typeof vi.spyOn>;
let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'chreode-telemetry-'));
  stderr = vi.spyOn(process.stderr, 'write');
  stdout = vi.spyOn(process.stdout, 'write');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

function expectSilent(): void {
  expect(stderr).not.toHaveBeenCalled();
  expect(stdout).not.toHaveBeenCalled();
}

describe('appendTelemetry', () => {
  it('does nothing when CHREODE_TELEMETRY is unset', () => {
    expect(appendTelemetry(r1, {})).toBeUndefined();
    expect(readdirSync(tmp)).toEqual([]);
    expectSilent();
  });

  it('treats an empty CHREODE_TELEMETRY as unset', () => {
    expect(() => appendTelemetry(r1, { CHREODE_TELEMETRY: '' })).not.toThrow();
    expect(readdirSync(tmp)).toEqual([]);
    expectSilent();
  });

  it('appends one JSON line per record, creating the directory', () => {
    const path = join(tmp, 'a', 'b', 't.jsonl');
    appendTelemetry(r1, { CHREODE_TELEMETRY: path });
    appendTelemetry(r2, { CHREODE_TELEMETRY: path });
    expect(readFileSync(path, 'utf8')).toBe(`${JSON.stringify(r1)}\n${JSON.stringify(r2)}\n`);
    expectSilent();
  });

  it('never throws on an unwritable path', () => {
    writeFileSync(join(tmp, 'blocker'), 'x');
    const env = { CHREODE_TELEMETRY: join(tmp, 'blocker', 't.jsonl') };
    expect(() => appendTelemetry(r1, env)).not.toThrow();
    expectSilent();
  });
});

describe('readTelemetry', () => {
  it('reads records in order', () => {
    const path = join(tmp, 't.jsonl');
    const r3: TelemetryRecord = { ...r1, file: 'src/c.spec.ts' };
    const env = { CHREODE_TELEMETRY: path };
    appendTelemetry(r1, env);
    appendTelemetry(r2, env);
    appendTelemetry(r3, env);
    expect(readTelemetry(path)).toEqual([r1, r2, r3]);
  });

  it('returns an empty array for a missing file', () => {
    expect(readTelemetry(join(tmp, 'nope.jsonl'))).toEqual([]);
  });

  it('returns an empty array for a directory at the path', () => {
    const path = join(tmp, 'dir.jsonl');
    mkdirSync(path);
    expect(() => readTelemetry(path)).not.toThrow();
    expect(readTelemetry(path)).toEqual([]);
    expectSilent();
  });

  it.skipIf(process.getuid?.() === 0)('returns an empty array for an unreadable file', () => {
    const path = join(tmp, 't.jsonl');
    writeFileSync(path, `${JSON.stringify(r1)}\n`);
    chmodSync(path, 0o000);
    expect(() => readTelemetry(path)).not.toThrow();
    expect(readTelemetry(path)).toEqual([]);
    expectSilent();
  });

  it('skips a line that does not parse', () => {
    const path = join(tmp, 't.jsonl');
    writeFileSync(path, [JSON.stringify(r1), '{not json', JSON.stringify(r2)].join('\n') + '\n');
    expect(readTelemetry(path)).toEqual([r1, r2]);
  });

  it('skips a line with no known type', () => {
    const path = join(tmp, 't.jsonl');
    const lines = [
      JSON.stringify(r1),
      '{"type":"grant"}',
      '{"no":"type"}',
      '42',
      'null',
      JSON.stringify(r2)
    ];
    writeFileSync(path, lines.join('\n') + '\n');
    expect(readTelemetry(path)).toEqual([r1, r2]);
  });

  it('skips a truncated last line and blank lines', () => {
    const path = join(tmp, 't.jsonl');
    writeFileSync(path, `${JSON.stringify(r1)}\n\n${JSON.stringify(r2)}\n{"type":"fi`);
    expect(readTelemetry(path)).toEqual([r1, r2]);
  });
});
