import type { AllowlistEntry } from '../../config/types.js';
import type { FlakeEvent } from '../../flakes/log.js';
import type { SignalSource } from '../../run/group.js';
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
  /** `requeued`: stopped to free memory, so it says nothing about the step. */
  outcome:
    | 'passed'
    | 'allowed-stderr'
    | 'failed'
    | 'failed-stderr'
    | 'timed-out'
    | 'interrupted'
    | 'requeued';
  exitCode: number | null;
  durationMs: number;
}

/** What the run tells one attempt of a step. */
export interface AttemptOptions {
  /** Keep the output apart and print it whole when the step ends, since others may be running. */
  keepOutput: boolean;
  /** Aborted when the step is to be stopped and run again. */
  stop: AbortSignal;
}

export interface ScheduledRunDeps {
  /** Opens a session with one unit, this step. `onWait` hears what it waits for; the session
   *  must print no wait lines itself. */
  openSession: (step: PlannedStep, onWait: (text: string | null) => void) => Promise<Session>;
  /** Hears what the run as a whole waits for: null while any step runs. */
  onWait?: (text: string | null) => void;
  /** Where SIGINT/SIGTERM arrive; defaults to the process. */
  signals?: SignalSource;
  runStep: (
    step: PlannedStep,
    env: Record<string, string>,
    onSpawn: (pid: number) => void,
    opts: AttemptOptions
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
}

export interface RunReport {
  exitCode: number;
  steps: StepResult[];
}
