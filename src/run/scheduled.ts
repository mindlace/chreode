import type { PlannedStep } from '../signoff/plan.js';
import { ENV, RERUN_DRAIN_MS, SchedulerWaitTimeout } from '../scheduler/contract/index.js';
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

export async function runScheduledSteps(
  steps: readonly PlannedStep[],
  deps: ScheduledRunDeps
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const [i, step] of steps.entries()) {
    const asked = deps.now();
    let grant: Grant;
    try {
      grant = await deps.session.acquire(i);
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
      return results;
    }
    const waitMs = deps.now() - asked;
    const first = await runUnderGrant(step, grant, deps);
    const attempt = first.attempt;
    const result: StepResult = {
      label: step.label,
      outcome: attempt.outcome === 'failed-stderr' ? 'failed' : attempt.outcome,
      exitCode: attempt.exitCode,
      durationMs: attempt.durationMs,
      waitMs,
      rerun: null
    };
    if ((attempt.outcome === 'failed' || attempt.outcome === 'timed-out') && first.released.coRan) {
      deps.log(`[chreode] ${step.label} failed while other work was running; rerunning it alone`);
      const rerunAsked = deps.now();
      let second: Grant | null = null;
      try {
        second = await deps.session.acquire(i, {
          attempt: 2,
          exclusive: true,
          maxWaitMs: RERUN_DRAIN_MS
        });
      } catch (err) {
        result.waitMs += deps.now() - rerunAsked;
        deps.log(
          err instanceof SchedulerWaitTimeout
            ? `[chreode] ${step.label} could not be rerun alone within 10m; keeping its failure`
            : `[chreode] ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (!second) {
        results.push(result);
        deps.onStep(result);
        return results;
      }
      result.waitMs += deps.now() - rerunAsked;
      const { attempt: again } = await runUnderGrant(step, second, deps, false);
      const passed = again.outcome === 'passed' || again.outcome === 'allowed-stderr';
      result.rerun = { passed, exitCode: again.exitCode, durationMs: again.durationMs };
      if (passed) {
        result.outcome = again.outcome === 'allowed-stderr' ? 'allowed-stderr' : 'passed-on-rerun';
        deps.log(`[chreode] ${step.label} passed alone: recorded as a flake`);
        recordFlake(step, attempt, first.failures, deps);
      } else {
        result.outcome = again.outcome === 'failed-stderr' ? 'failed' : again.outcome;
      }
    }
    results.push(result);
    deps.onStep(result);
    if (
      result.outcome !== 'passed' &&
      result.outcome !== 'allowed-stderr' &&
      result.outcome !== 'passed-on-rerun'
    ) {
      return results;
    }
  }
  return results;
}
