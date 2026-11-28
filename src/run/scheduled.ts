import type { PlannedStep } from '../signoff/plan.js';
import type {
  ScheduledRunDeps,
  StepResult,
  StepRunnerOptions,
  UnitSpec
} from '../scheduler/contract/index.js';

export function unitsFor(_steps: readonly PlannedStep[], _repo: string, _cwd: string): UnitSpec[] {
  throw new Error('not implemented: unitsFor');
}

export function runScheduledSteps(
  _steps: readonly PlannedStep[],
  _deps: ScheduledRunDeps
): Promise<StepResult[]> {
  throw new Error('not implemented: runScheduledSteps');
}

export function stepRunner(_opts: StepRunnerOptions): ScheduledRunDeps['runStep'] {
  throw new Error('not implemented: stepRunner');
}
