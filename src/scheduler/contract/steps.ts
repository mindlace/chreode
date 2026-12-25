import type { AllowlistEntry } from '../../config/types.js';
import type { FlakeEvent } from '../../flakes/log.js';
import type { PlannedStep } from '../../signoff/plan.js';
import type { Session } from './session.js';
import type { TelemetryRecord } from './telemetry.js';

export interface StepResult {
  label: string;
  outcome: 'passed' | 'allowed-stderr' | 'passed-on-rerun' | 'failed' | 'timed-out' | 'interrupted';
  exitCode: number | null;
  durationMs: number;
  waitMs: number;
  rerun: { passed: boolean; exitCode: number | null; durationMs: number } | null;
}

export interface StepAttempt {
  outcome: 'passed' | 'allowed-stderr' | 'failed' | 'failed-stderr' | 'timed-out' | 'interrupted';
  exitCode: number | null;
  durationMs: number;
}

export interface ScheduledRunDeps {
  session: Session;
  runStep: (
    step: PlannedStep,
    env: Record<string, string>,
    onSpawn: (pid: number) => void
  ) => Promise<StepAttempt>;
  readTelemetry: (path: string) => TelemetryRecord[];
  appendFlake: ((event: FlakeEvent) => void) | null;
  sha: string | null;
  now: () => number;
  log: (m: string) => void;
  onStep: (result: StepResult) => void;
}

export interface StepRunnerOptions {
  allowStderr: boolean;
  allowlist: readonly AllowlistEntry[];
  env: NodeJS.ProcessEnv;
  /** Where steps run; the current directory when absent. */
  cwd?: string;
}

export const RERUN_DRAIN_MS = 10 * 60_000;

export interface RunReport {
  exitCode: number;
  steps: StepResult[];
}
