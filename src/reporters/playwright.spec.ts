import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestCase, TestResult } from 'playwright/types/testReporter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlakeEvent } from '../flakes/log.js';
import type { TelemetryRecord } from '../scheduler/contract/index.js';
import type { FlakeReporterOptions } from './options.js';
import PlaywrightFlakeReporter from './playwright.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function fakeTest(id: string, project = 'chromium', file = 'e2e/dep.spec.ts'): TestCase {
  return {
    id,
    titlePath: () => ['', project, file, 'deps', 'link navigates'],
    location: { file: join(ROOT, file), line: 27, column: 1 }
  } as unknown as TestCase;
}

function attempt(retry: number, status: string, over: Record<string, unknown> = {}): TestResult {
  return {
    retry,
    status,
    attachments: [],
    error: { message: `attempt ${retry} failed` },
    ...over
  } as unknown as TestResult;
}

function collect(options: FlakeReporterOptions = {}) {
  const events: FlakeEvent[] = [];
  const reporter = new PlaywrightFlakeReporter({ ...options, append: (e) => void events.push(e) });
  return { events, reporter };
}

beforeEach(() => {
  // Keep reporter specs out of any CHREODE_TELEMETRY inherited from a gated run.
  vi.stubEnv('CHREODE_TELEMETRY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PlaywrightFlakeReporter', () => {
  it('records a retry-pass with the first attempt error, its trace, and the sha', () => {
    vi.stubEnv('CHREODE_HEAD', 'abc123');
    const { events, reporter } = collect();
    const test = fakeTest('t1');
    const trace = {
      name: 'trace',
      path: 'test-results/x/trace.zip',
      contentType: 'application/zip'
    };
    reporter.onTestEnd(test, attempt(0, 'failed', { attachments: [trace] }));
    reporter.onTestEnd(test, attempt(1, 'passed'));
    expect(events).toEqual([
      {
        kind: 'e2e',
        runner: 'playwright',
        project: 'chromium',
        file: 'e2e/dep.spec.ts',
        title: 'deps › link navigates',
        firstAttemptError: 'attempt 0 failed',
        tracePath: 'test-results/x/trace.zip',
        sha: 'abc123',
        at: expect.any(String)
      }
    ]);
  });

  it('records nothing for a straight pass, a hard fail, or a first-attempt pass', () => {
    const { events, reporter } = collect();
    reporter.onTestEnd(fakeTest('pass'), attempt(0, 'passed'));
    const failing = fakeTest('fail');
    reporter.onTestEnd(failing, attempt(0, 'failed'));
    reporter.onTestEnd(failing, attempt(1, 'failed'));
    reporter.onTestEnd(fakeTest('lone-retry'), attempt(1, 'passed'));
    expect(events).toEqual([]);
  });

  it('charges the first failed attempt when several fail before a pass', () => {
    const { events, reporter } = collect();
    const test = fakeTest('t2');
    reporter.onTestEnd(test, attempt(0, 'failed'));
    reporter.onTestEnd(test, attempt(1, 'timedOut'));
    reporter.onTestEnd(test, attempt(2, 'passed'));
    expect(events).toHaveLength(1);
    expect(events[0]!.firstAttemptError).toBe('attempt 0 failed');
  });

  it('honours the kind and projects options', () => {
    const { events, reporter } = collect({
      kind: (project) => `e2e-${project}`,
      projects: ['chromium']
    });
    for (const project of ['chromium', 'mobile']) {
      const test = fakeTest(`t-${project}`, project);
      reporter.onTestEnd(test, attempt(0, 'failed'));
      reporter.onTestEnd(test, attempt(1, 'passed'));
    }
    expect(events.map((e) => [e.kind, e.project])).toEqual([['e2e-chromium', 'chromium']]);
  });

  it('strips ANSI colour codes from the error and omits an absent sha', () => {
    vi.stubEnv('CHREODE_HEAD', '');
    const esc = String.fromCharCode(27);
    const { events, reporter } = collect();
    const test = fakeTest('t3');
    reporter.onTestEnd(
      test,
      attempt(0, 'failed', { error: { message: `${esc}[31mexpected 1${esc}[39m` } })
    );
    reporter.onTestEnd(test, attempt(1, 'passed'));
    expect(events[0]!.firstAttemptError).toBe('expected 1');
    expect(events[0]).not.toHaveProperty('sha');
    expect(events[0]).not.toHaveProperty('tracePath');
  });
});

function collectAll(options: FlakeReporterOptions = {}) {
  const events: FlakeEvent[] = [];
  const records: TelemetryRecord[] = [];
  const reporter = new PlaywrightFlakeReporter({
    ...options,
    append: (e) => void events.push(e),
    telemetry: (r) => void records.push(r)
  });
  const end = () => reporter.onEnd();
  return { events, records, reporter, end };
}

const fileRecord = (over: Record<string, unknown>) => ({
  type: 'file',
  runner: 'playwright',
  project: 'chromium',
  file: 'e2e/dep.spec.ts',
  ...over
});

const trace = { name: 'trace', path: 'test-results/x/trace.zip', contentType: 'application/zip' };

describe('PlaywrightFlakeReporter telemetry', () => {
  it('writes a file record for a passing file', () => {
    vi.stubEnv('CHREODE_HEAD', 'abc123');
    const { records, reporter, end } = collectAll();
    reporter.onTestEnd(fakeTest('t1'), attempt(0, 'passed', { duration: 100 }));
    reporter.onTestEnd(fakeTest('t2'), attempt(0, 'passed', { duration: 50 }));
    end();
    expect(records).toEqual([fileRecord({ durationMs: 150, tests: 2, failed: 0, retried: 0 })]);
  });

  it('writes a failure record for a failed test', () => {
    vi.stubEnv('CHREODE_HEAD', 'abc123');
    for (const status of ['failed', 'timedOut']) {
      const { records, reporter, end } = collectAll();
      reporter.onTestEnd(
        fakeTest('t1'),
        attempt(0, status, { duration: 30, attachments: [trace] })
      );
      end();
      expect(records).toEqual([
        fileRecord({ durationMs: 30, tests: 1, failed: 1, retried: 0 }),
        {
          type: 'failure',
          event: {
            kind: 'e2e',
            runner: 'playwright',
            project: 'chromium',
            file: 'e2e/dep.spec.ts',
            title: 'deps › link navigates',
            firstAttemptError: 'attempt 0 failed',
            tracePath: 'test-results/x/trace.zip',
            sha: 'abc123',
            at: expect.any(String)
          }
        }
      ]);
    }
  });

  it('gives a flake event and no failure record for a retried-then-passed test', () => {
    const { events, records, reporter, end } = collectAll();
    const test = fakeTest('t1');
    reporter.onTestEnd(test, attempt(0, 'failed', { duration: 30 }));
    reporter.onTestEnd(test, attempt(1, 'passed', { duration: 20 }));
    end();
    expect(events).toHaveLength(1);
    expect(records).toEqual([fileRecord({ durationMs: 50, tests: 1, failed: 0, retried: 1 })]);
  });

  it('writes one failure from the last attempt of a test that failed every retry', () => {
    const { events, records, reporter, end } = collectAll();
    const test = fakeTest('t1');
    reporter.onTestEnd(test, attempt(0, 'failed', { duration: 10 }));
    reporter.onTestEnd(test, attempt(1, 'failed', { duration: 20 }));
    const last = { ...trace, path: 'test-results/x-retry2/trace.zip' };
    reporter.onTestEnd(test, attempt(2, 'failed', { duration: 30, attachments: [last] }));
    end();
    expect(events).toEqual([]);
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual(fileRecord({ durationMs: 60, tests: 1, failed: 1, retried: 1 }));
    expect(records[1]).toMatchObject({
      type: 'failure',
      event: {
        firstAttemptError: 'attempt 2 failed',
        tracePath: 'test-results/x-retry2/trace.zip'
      }
    });
  });

  it('counts a skipped or interrupted test without a failure', () => {
    const { records, reporter, end } = collectAll();
    reporter.onTestEnd(fakeTest('t1'), attempt(0, 'skipped', { duration: 0 }));
    reporter.onTestEnd(fakeTest('t2'), attempt(0, 'interrupted', { duration: 0 }));
    end();
    expect(records).toEqual([fileRecord({ durationMs: 0, tests: 2, failed: 0, retried: 0 })]);
  });

  it('keeps one file record per project and file', () => {
    const { records, reporter, end } = collectAll();
    reporter.onTestEnd(fakeTest('t1'), attempt(0, 'passed', { duration: 1 }));
    reporter.onTestEnd(fakeTest('t2', 'firefox'), attempt(0, 'passed', { duration: 1 }));
    reporter.onTestEnd(
      fakeTest('t3', 'chromium', 'e2e/other.spec.ts'),
      attempt(0, 'passed', { duration: 1 })
    );
    end();
    expect(records.map((r) => (r.type === 'file' ? [r.project, r.file] : null))).toEqual([
      ['chromium', 'e2e/dep.spec.ts'],
      ['firefox', 'e2e/dep.spec.ts'],
      ['chromium', 'e2e/other.spec.ts']
    ]);
  });

  it('filters telemetry with the projects option', () => {
    const { records, reporter, end } = collectAll({ projects: ['chromium'] });
    reporter.onTestEnd(fakeTest('t1', 'firefox'), attempt(0, 'failed', { duration: 5 }));
    end();
    expect(records).toEqual([]);
  });

  it('still does not print to stdio', () => {
    expect(collectAll().reporter.printsToStdio()).toBe(false);
  });
});
