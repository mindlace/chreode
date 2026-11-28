import type { Reporter, TestCase, TestResult } from 'playwright/types/testReporter';
import { appendTelemetry } from '../telemetry/index.js';
import type { TelemetryRecord } from '../scheduler/contract/index.js';
import { repoRelative, truncateError, type FlakeEvent } from '../flakes/log.js';
import {
  defaultAppend,
  headSha,
  resolveKind,
  wants,
  type FlakeReporterOptions
} from './options.js';

interface FileTotals {
  project: string;
  file: string;
  durationMs: number;
  /** Each test with its latest result. */
  tests: Map<string, { test: TestCase; result: TestResult; retried: boolean }>;
}

/**
 * Records every test that failed (or timed out) and then passed on a retry. Playwright loads
 * reporters by module specifier, hence the default export. Imports Playwright's types only.
 */
export default class PlaywrightFlakeReporter implements Reporter {
  private readonly options: FlakeReporterOptions;
  private readonly append: (event: FlakeEvent) => void;
  /** The first failed attempt of each test that has not passed yet. */
  private readonly failed = new Map<string, TestResult>();

  private readonly telemetry: (record: TelemetryRecord) => void;
  /** Keyed by project and file, in first-seen order. */
  private readonly files = new Map<string, FileTotals>();

  constructor(options: FlakeReporterOptions = {}) {
    this.options = options;
    this.append = options.append ?? defaultAppend;
    this.telemetry = options.telemetry ?? ((r) => appendTelemetry(r));
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.record(test, result);
    if (result.status === 'failed' || result.status === 'timedOut') {
      if (!this.failed.has(test.id)) this.failed.set(test.id, result);
      return;
    }
    const first = this.failed.get(test.id);
    if (result.status !== 'passed' || result.retry === 0 || first === undefined) return;
    this.failed.delete(test.id);
    if (!wants(this.options.projects, test.titlePath()[1] ?? '')) return;
    this.append(this.event(test, first));
  }

  onEnd(): void {
    for (const totals of this.files.values()) {
      if (!wants(this.options.projects, totals.project)) continue;
      const tests = [...totals.tests.values()];
      const failures = tests.filter(
        (t) => t.result.status === 'failed' || t.result.status === 'timedOut'
      );
      this.telemetry({
        type: 'file',
        runner: 'playwright',
        project: totals.project,
        file: totals.file,
        durationMs: Math.round(totals.durationMs),
        tests: tests.length,
        failed: failures.length,
        retried: tests.filter((t) => t.retried).length
      });
      for (const { test, result } of failures) {
        this.telemetry({ type: 'failure', event: this.event(test, result) });
      }
    }
  }

  private record(test: TestCase, result: TestResult): void {
    const project = test.titlePath()[1] ?? '';
    const file = repoRelative(test.location.file);
    const key = `${project}\0${file}`;
    let totals = this.files.get(key);
    if (totals === undefined) {
      totals = { project, file, durationMs: 0, tests: new Map() };
      this.files.set(key, totals);
    }
    totals.durationMs += result.duration;
    const retried = (totals.tests.get(test.id)?.retried ?? false) || result.retry > 0;
    totals.tests.set(test.id, { test, result, retried });
  }

  /** The event for `result`, the flake's first failed attempt or a failure's latest one. */
  private event(test: TestCase, result: TestResult): FlakeEvent {
    // ['', project, file, ...describes, title]
    const titlePath = test.titlePath();
    const project = titlePath[1] ?? '';
    const trace = result.attachments.find((a) => a.name === 'trace')?.path;
    return {
      kind: resolveKind(this.options.kind, project, 'e2e'),
      runner: 'playwright',
      project,
      file: repoRelative(test.location.file),
      title: titlePath.slice(3).join(' › '),
      firstAttemptError: truncateError(result.error?.message),
      ...(trace ? { tracePath: trace } : {}),
      ...headSha(),
      at: new Date().toISOString()
    };
  }

  printsToStdio(): boolean {
    return false;
  }
}
