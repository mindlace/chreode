import type { PlannedStep } from '../signoff/plan.js';
import { ENV } from '../scheduler/contract/index.js';
import type {
  Grant,
  ScheduledRunDeps,
  StepAttempt,
  StepResult,
  StepRunnerOptions,
  TelemetryRecord,
  UnitOutcome,
  UnitSpec
} from '../scheduler/contract/index.js';
import type { FlakeEvent } from '../flakes/log.js';
import { runStepAttempt } from './step.js';

export function unitsFor(steps: readonly PlannedStep[], repo: string, cwd: string): UnitSpec[] {
  return steps.map((step) => ({
    key: { repo, label: step.label, variant: '' },
    cwd,
    command: step.command,
    holds: step.holds
  }));
}

export function stepRunner(opts: StepRunnerOptions): ScheduledRunDeps['runStep'] {
  return (step, env, onSpawn) => runStepAttempt(step, opts, env, onSpawn);
}

function releaseState(outcome: StepAttempt['outcome']): UnitOutcome['state'] {
  switch (outcome) {
    case 'passed':
    case 'allowed-stderr':
      return 'passed';
    case 'failed':
    case 'failed-stderr':
      return 'failed';
    default:
      return outcome;
  }
}

/** One attempt under a grant: run, read failure telemetry if it is still needed, release. */
async function runUnderGrant(
  step: PlannedStep,
  grant: Grant,
  deps: ScheduledRunDeps,
  readFailures = true
): Promise<{
  attempt: StepAttempt;
  released: { coRan: boolean };
  failures: TelemetryRecord[];
}> {
  const began = deps.now();
  let attempt: StepAttempt;
  try {
    attempt = await deps.runStep(step, grant.env, (pid) => grant.started(pid, pid));
  } catch (err) {
    await grant.release({ state: 'failed', exitCode: null, durationMs: deps.now() - began });
    throw err;
  }
  let failures: TelemetryRecord[] = [];
  const telemetryPath = grant.env[ENV.telemetry];
  if (
    readFailures &&
    (attempt.outcome === 'failed' || attempt.outcome === 'timed-out') &&
    telemetryPath
  ) {
    failures = deps.readTelemetry(telemetryPath).filter((r) => r.type === 'failure');
  }
  const released = await grant.release({
    state: releaseState(attempt.outcome),
    exitCode: attempt.exitCode,
    durationMs: attempt.durationMs
  });
  return { attempt, released, failures };
}

function recordFlake(
  step: PlannedStep,
  first: StepAttempt,
  failures: TelemetryRecord[],
  deps: ScheduledRunDeps
): void {
  if (!deps.appendFlake) return;
  const events = failures.flatMap((r) => (r.type === 'failure' ? [r.event] : []));
  if (events.length === 0) {
    const stepEvent: FlakeEvent = {
      kind: 'load',
      runner: 'step',
      project: '',
      file: step.label,
      // Part of the title its GitHub issue is found by, so it stays though the rerun is not alone.
      title: 'failed under load, passed alone',
      firstAttemptError:
        first.outcome === 'timed-out' ? 'timed out' : `exit code ${first.exitCode}`,
      ...(deps.sha ? { sha: deps.sha } : {}),
      at: new Date(deps.now()).toISOString()
    };
    deps.appendFlake(stepEvent);
    return;
  }
  for (const event of events)
    deps.appendFlake({ ...event, ...(deps.sha ? { sha: deps.sha } : {}) });
}

const PASSES: ReadonlySet<StepResult['outcome']> = new Set([
  'passed',
  'allowed-stderr',
  'passed-on-rerun'
]);

/** The last line of a run that failed, naming every step that did; null when none did. */
export function failureLine(results: readonly StepResult[]): string | null {
  const failed = results.filter((r) => !PASSES.has(r.outcome));
  if (failed.length === 0) return null;
  return `[chreode] FAILED at: ${failed.map((r) => `${r.label} (${failureReason(r)})`).join(', ')}`;
}

function failureReason(result: StepResult): string {
  if (result.outcome === 'timed-out') return 'timed out';
  if (result.outcome === 'interrupted') return 'interrupted';
  const { exitCode } = result.rerun ?? result;
  if (exitCode === null) return 'killed';
  return exitCode === 0 ? 'unexpected stderr' : `exit ${exitCode}`;
}

/** A step that failed beside other work and waits for its one rerun. */
interface Rerun {
  index: number;
  step: PlannedStep;
  first: StepAttempt;
  failures: TelemetryRecord[];
  /** The failure, until the rerun replaces it. */
  result: StepResult;
}

const shownOutcome = (outcome: StepAttempt['outcome']): StepResult['outcome'] =>
  outcome === 'failed-stderr' ? 'failed' : outcome;

/** Runs a failed step again and puts what came of it in its result. False when the run must
 *  start nothing more: it was interrupted, or no grant can be had. */
async function rerunStep(rerun: Rerun, deps: ScheduledRunDeps): Promise<boolean> {
  const { index, step, first, failures, result } = rerun;
  const asked = deps.now();
  let grant: Grant;
  try {
    grant = await deps.session.acquire(index, { attempt: 2, exclusive: false });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    deps.log(`[chreode] ${step.label} could not be rerun (${why}); keeping its failure`);
    return false;
  } finally {
    result.waitMs += deps.now() - asked;
  }
  const { attempt: again } = await runUnderGrant(step, grant, deps, false);
  const passed = again.outcome === 'passed' || again.outcome === 'allowed-stderr';
  result.rerun = { passed, exitCode: again.exitCode, durationMs: again.durationMs };
  result.outcome = again.outcome === 'passed' ? 'passed-on-rerun' : shownOutcome(again.outcome);
  if (passed) {
    deps.log(`[chreode] ${step.label} passed on the rerun: recorded as a flake`);
    recordFlake(step, first, failures, deps);
  }
  return again.outcome !== 'interrupted';
}

/**
 * Runs every step, whatever fails, then once more each that failed beside other work. Stops
 * only when it is interrupted or cannot get a grant. `onStep` hears each step once, when its
 * result is final; the results returned are in the order of `steps`.
 */
export async function runScheduledSteps(
  steps: readonly PlannedStep[],
  deps: ScheduledRunDeps
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const reruns: Rerun[] = [];
  let stopped = false;
  try {
    for (const [index, step] of steps.entries()) {
      const asked = deps.now();
      let grant: Grant;
      try {
        grant = await deps.session.acquire(index);
      } catch (err) {
        const result: StepResult = {
          label: step.label,
          outcome: 'interrupted',
          exitCode: null,
          durationMs: 0,
          waitMs: deps.now() - asked,
          rerun: null
        };
        deps.log(`[chreode] ${err instanceof Error ? err.message : String(err)}`);
        results.push(result);
        deps.onStep(result);
        stopped = true;
        break;
      }
      const waitMs = deps.now() - asked;
      const { attempt, released, failures } = await runUnderGrant(step, grant, deps);
      const result: StepResult = {
        label: step.label,
        outcome: shownOutcome(attempt.outcome),
        exitCode: attempt.exitCode,
        durationMs: attempt.durationMs,
        waitMs,
        rerun: null
      };
      results.push(result);
      const mayBeLoad = attempt.outcome === 'failed' || attempt.outcome === 'timed-out';
      if (mayBeLoad && released.coRan && step.rerun) {
        deps.log(
          `[chreode] ${step.label} failed while other work was running; rerunning it after the other steps`
        );
        reruns.push({ index, step, first: attempt, failures, result });
        continue;
      }
      deps.onStep(result);
      if (attempt.outcome === 'interrupted') {
        stopped = true;
        break;
      }
    }
    for (let next = reruns[0]; !stopped && next !== undefined; next = reruns[0]) {
      stopped = !(await rerunStep(next, deps));
      reruns.shift();
      deps.onStep(next.result);
    }
  } finally {
    // Those that will not be rerun keep their failure.
    for (const { result } of reruns) deps.onStep(result);
  }
  return results;
}
