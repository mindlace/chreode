import type { Reporter, TestCase, TestModule, TestSuite } from 'vitest/node';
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

interface Where {
  project: string;
  file: string;
}

/**
 * Records flake events (tests that passed after at least one retry) and telemetry (per-file
 * records and failure events). vitest reporters are a root-level
 * option, so instantiate this in the root config's `reporters`; it sees every project and
 * filters with `projects`. Imports vitest's types only.
 */
export class VitestFlakeReporter implements Reporter {
  private readonly options: FlakeReporterOptions;
  private readonly append: (event: FlakeEvent) => void;
  private readonly telemetry: (record: TelemetryRecord) => void;

  constructor(options: FlakeReporterOptions = {}) {
    this.options = options;
    this.append = options.append ?? defaultAppend;
    this.telemetry = options.telemetry ?? ((r) => appendTelemetry(r));
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    for (const testModule of testModules) {
      const project = testModule.project.name;
      if (!wants(this.options.projects, project)) continue;
      const where = { project, file: repoRelative(testModule.moduleId) };
      const counts: Counts = { tests: 0, failed: 0, retried: 0, failures: [] };
      this.walk(testModule.children.array(), [], where, counts);
      this.telemetry({
        type: 'file',
        runner: 'vitest',
        project,
        file: where.file,
        durationMs: Math.round(testModule.diagnostic?.()?.duration ?? 0),
        tests: counts.tests,
        failed: counts.failed,
        retried: counts.retried
      });
      for (const event of counts.failures) this.telemetry({ type: 'failure', event });
    }
  }

  private event(where: Where, titles: string[], name: string, error: string | undefined) {
    return {
      kind: resolveKind(this.options.kind, where.project, where.project || 'unit'),
      runner: 'vitest' as const,
      project: where.project,
      file: where.file,
      title: [...titles, name].join(' › '),
      firstAttemptError: truncateError(error),
      ...headSha(),
      at: new Date().toISOString()
    };
  }

  private walk(
    entities: ReadonlyArray<TestSuite | TestCase>,
    titles: string[],
    where: Where,
    counts: Counts
  ): void {
    for (const entity of entities) {
      if (entity.type === 'suite') {
        this.walk(entity.children.array(), [...titles, entity.name], where, counts);
        continue;
      }
      counts.tests += 1;
      const result = entity.result();
      // A test that passed on retry still reports the errors of its failed attempts.
      const event = this.event(where, titles, entity.name, result.errors?.[0]?.message);
      if (result.state === 'failed') {
        counts.failed += 1;
        counts.failures.push(event);
      }
      if ((entity.diagnostic()?.retryCount ?? 0) > 0) {
        counts.retried += 1;
        if (result.state === 'passed') this.append(event);
      }
    }
  }
}

interface Counts {
  tests: number;
  failed: number;
  retried: number;
  failures: FlakeEvent[];
}

export default VitestFlakeReporter;
