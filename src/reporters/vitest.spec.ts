import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestModule } from 'vitest/node';
import { truncateError, type FlakeEvent } from '../flakes/log.js';
import type { TelemetryRecord } from '../scheduler/contract/index.js';
import type { FlakeReporterOptions } from './options.js';
import VitestFlakeReporter from './vitest.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

type Entity = Record<string, unknown>;

function testCase(
  name: string,
  state: string,
  retryCount: number,
  errors?: { message: string }[]
): Entity {
  return {
    type: 'test',
    name,
    result: () => ({ state, errors }),
    diagnostic: () => ({ retryCount })
  };
}

function testSuite(name: string, children: Entity[]): Entity {
  return { type: 'suite', name, children: { array: () => children } };
}

function testModule(
  project: string,
  file: string,
  children: Entity[],
  duration?: number
): TestModule {
  return {
    project: { name: project },
    moduleId: join(ROOT, file),
    children: { array: () => children },
    diagnostic: duration === undefined ? () => undefined : () => ({ duration })
  } as unknown as TestModule;
}

const TREE = [
  testSuite('store', [
    testSuite('realtime', [
      testCase('broadcasts', 'passed', 1, [{ message: 'waitFor: not satisfied within 1000ms' }])
    ]),
    testCase('straight pass', 'passed', 0),
    testCase('hard fail', 'failed', 1, [{ message: 'nope' }])
  ])
];

function collect(options: FlakeReporterOptions = {}) {
  const events: FlakeEvent[] = [];
  const reporter = new VitestFlakeReporter({ ...options, append: (e) => void events.push(e) });
  return { events, reporter };
}

// Simulates a gated run that inherits CHREODE_TELEMETRY. Registered before the guard below, so
// the guard has to win; only active inside the regression describe at the end of this file.
let inheritedPath: string | undefined;
beforeEach(() => {
  if (inheritedPath) vi.stubEnv('CHREODE_TELEMETRY', inheritedPath);
});

beforeEach(() => {
  // Keep reporter specs out of any CHREODE_TELEMETRY inherited from a gated run.
  vi.stubEnv('CHREODE_TELEMETRY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('VitestFlakeReporter', () => {
  it('records a retried pass with its nested suite title and first error', () => {
    vi.stubEnv('CHREODE_HEAD', 'abc123');
    const { events, reporter } = collect();
    reporter.onTestRunEnd([testModule('client', 'src/store.spec.ts', TREE)]);
    expect(events).toEqual([
      {
        kind: 'client',
        runner: 'vitest',
        project: 'client',
        file: 'src/store.spec.ts',
        title: 'store › realtime › broadcasts',
        firstAttemptError: 'waitFor: not satisfied within 1000ms',
        sha: 'abc123',
        at: expect.any(String)
      }
    ]);
  });

  it("defaults the kind to 'unit' when the project has no name", () => {
    const { events, reporter } = collect();
    reporter.onTestRunEnd([testModule('', 'src/store.spec.ts', TREE)]);
    expect(events.map((e) => [e.kind, e.project])).toEqual([['unit', '']]);
  });

  it('honours the kind and projects options, and tolerates an empty run', () => {
    const { events, reporter } = collect({ kind: 'ui', projects: ['client'] });
    reporter.onTestRunEnd([
      testModule('server', 'src/a.spec.ts', TREE),
      testModule('client', 'src/b.spec.ts', TREE)
    ]);
    reporter.onTestRunEnd([]);
    expect(events.map((e) => [e.kind, e.file])).toEqual([['ui', 'src/b.spec.ts']]);
  });

  it('tolerates a test with no diagnostic (it never ran)', () => {
    const { events, reporter } = collect();
    const neverRan = { ...testCase('skipped', 'skipped', 0), diagnostic: () => undefined };
    reporter.onTestRunEnd([testModule('client', 'src/c.spec.ts', [neverRan])]);
    expect(events).toEqual([]);
  });
});

function collectBoth(options: FlakeReporterOptions = {}) {
  const events: FlakeEvent[] = [];
  const records: TelemetryRecord[] = [];
  const reporter = new VitestFlakeReporter({
    ...options,
    append: (e) => void events.push(e),
    telemetry: (r) => void records.push(r)
  });
  return { events, records, reporter };
}

describe('VitestFlakeReporter telemetry', () => {
  it('writes a file record for a passing file', () => {
    const { events, records, reporter } = collectBoth();
    reporter.onTestRunEnd([
      testModule(
        'client',
        'src/ok.spec.ts',
        [testCase('a', 'passed', 0), testCase('b', 'passed', 0)],
        12.6
      )
    ]);
    expect(records).toEqual([
      {
        type: 'file',
        runner: 'vitest',
        project: 'client',
        file: 'src/ok.spec.ts',
        durationMs: 13,
        tests: 2,
        failed: 0,
        retried: 0
      }
    ]);
    expect(events).toEqual([]);
  });

  it('writes a failure record for a failed test', () => {
    vi.stubEnv('CHREODE_HEAD', 'abc123');
    const { records, reporter } = collectBoth();
    reporter.onTestRunEnd([testModule('client', 'src/store.spec.ts', TREE, 40)]);
    expect(records).toEqual([
      {
        type: 'file',
        runner: 'vitest',
        project: 'client',
        file: 'src/store.spec.ts',
        durationMs: 40,
        tests: 3,
        failed: 1,
        retried: 2
      },
      {
        type: 'failure',
        event: {
          kind: 'client',
          runner: 'vitest',
          project: 'client',
          file: 'src/store.spec.ts',
          title: 'store › hard fail',
          firstAttemptError: 'nope',
          sha: 'abc123',
          at: expect.any(String)
        }
      }
    ]);
  });

  it('gives a flake event and no failure record for a retried-then-passed test', () => {
    const { events, records, reporter } = collectBoth();
    reporter.onTestRunEnd([
      testModule('client', 'src/f.spec.ts', [testCase('flaky', 'passed', 2, [{ message: 'x' }])])
    ]);
    expect(events).toHaveLength(1);
    expect(records).toEqual([expect.objectContaining({ type: 'file', retried: 1, failed: 0 })]);
  });

  it('truncates the failure error as flake errors are truncated', () => {
    const message = Array.from({ length: 45 }, (_, i) => `line ${i}`).join('\n');
    const { records, reporter } = collectBoth();
    reporter.onTestRunEnd([
      testModule('client', 'src/t.spec.ts', [
        testCase('long', 'failed', 0, [{ message }]),
        testCase('bare', 'failed', 0)
      ])
    ]);
    const errors = records.flatMap((r) =>
      r.type === 'failure' ? [r.event.firstAttemptError] : []
    );
    expect(errors).toEqual([truncateError(message), '(first attempt error unavailable)']);
    expect(errors[0].split('\n')).toHaveLength(40);
  });

  it('filters telemetry with the projects option', () => {
    const { records, reporter } = collectBoth({ projects: ['client'] });
    reporter.onTestRunEnd([
      testModule('server', 'src/a.spec.ts', TREE),
      testModule('client', 'src/b.spec.ts', TREE)
    ]);
    const files = records.flatMap((r) => (r.type === 'file' ? [[r.project, r.file]] : []));
    expect(files).toEqual([['client', 'src/b.spec.ts']]);
    expect(records.every((r) => r.type === 'file' || r.event.project === 'client')).toBe(true);
  });

  it('writes a zero file record for a module with no diagnostic and no tests', () => {
    const { records, reporter } = collectBoth();
    reporter.onTestRunEnd([testModule('client', 'src/broken.spec.ts', [])]);
    expect(records).toEqual([
      {
        type: 'file',
        runner: 'vitest',
        project: 'client',
        file: 'src/broken.spec.ts',
        durationMs: 0,
        tests: 0,
        failed: 0,
        retried: 0
      }
    ]);
  });
});

describe('VitestFlakeReporter env isolation', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'chreode-reporter-env-'));
    inheritedPath = join(dir, 'inherited.jsonl');
  });
  afterAll(() => {
    inheritedPath = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not write default-sink telemetry into an inherited CHREODE_TELEMETRY file', () => {
    // collect() injects no telemetry sink, so the reporter uses the default appendTelemetry sink.
    const { reporter } = collect();
    reporter.onTestRunEnd([testModule('client', 'src/store.spec.ts', TREE)]);
    expect(existsSync(inheritedPath!)).toBe(false);
  });
});
