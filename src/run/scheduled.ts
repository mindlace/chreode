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
  deps: ScheduledRunDeps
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
  if ((attempt.outcome === 'failed' || attempt.outcome === 'timed-out') && telemetryPath) {
    failures = deps.readTelemetry(telemetryPath).filter((r) => r.type === 'failure');
  }
  const released = await grant.release({
    state: releaseState(attempt.outcome),
    exitCode: attempt.exitCode,
    durationMs: attempt.durationMs
  });
  return { attempt, released, failures };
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
    const { attempt } = await runUnderGrant(step, grant, deps);
    const result: StepResult = {
      label: step.label,
      outcome: attempt.outcome === 'failed-stderr' ? 'failed' : attempt.outcome,
      exitCode: attempt.exitCode,
      durationMs: attempt.durationMs,
      waitMs,
      rerun: null
    };
    results.push(result);
    deps.onStep(result);
    if (result.outcome !== 'passed' && result.outcome !== 'allowed-stderr') return results;
  }
  return results;
}
