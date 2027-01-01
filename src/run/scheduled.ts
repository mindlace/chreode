import type { PlannedStep } from '../signoff/plan.js';
import { ENV, SchedulerCancelled } from '../scheduler/contract/index.js';
import type {
  AttemptOptions,
  Grant,
  ScheduledRunDeps,
  Session,
  StepAttempt,
  StepResult,
  StepRunnerOptions,
  TelemetryRecord,
  UnitOutcome,
  UnitSpec
} from '../scheduler/contract/index.js';
import type { FlakeEvent } from '../flakes/log.js';
import { onInterrupt } from './group.js';
import { runStepAttempt } from './step.js';
import { runWaits } from './waits.js';

/** How long a step may wait for its grant. Every step of a run waits from the start, also while
 *  the others run, so it is far longer than one wait for the machine. */
export const STEP_MAX_WAIT_MS = 4 * 60 * 60_000;

export function unitsFor(steps: readonly PlannedStep[], repo: string, cwd: string): UnitSpec[] {
  return steps.map((step) => ({
    key: { repo, label: step.label, variant: '' },
    cwd,
    command: step.command
  }));
}

export function stepRunner(opts: StepRunnerOptions): ScheduledRunDeps['runStep'] {
  return (step, env, onSpawn, attempt) =>
    runStepAttempt(step, { ...opts, ...attempt }, env, onSpawn);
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

interface TryOptions extends Pick<AttemptOptions, 'keepOutput'> {
  /** Whether the failures the reporters recorded are wanted. */
  readFailures: boolean;
}

/** One attempt under a grant: run, read failure telemetry if it is still needed, release. */
async function runUnderGrant(
  step: PlannedStep,
  grant: Grant,
  deps: ScheduledRunDeps,
  opts: TryOptions
): Promise<{
  attempt: StepAttempt;
  released: { coRan: boolean };
  failures: TelemetryRecord[];
}> {
  const began = deps.now();
  const stopping = new AbortController();
  grant.onRequeue(() => stopping.abort());
  let attempt: StepAttempt;
  try {
    attempt = await deps.runStep(step, grant.env, (pid) => grant.started(pid, pid), {
      keepOutput: opts.keepOutput,
      stop: stopping.signal
    });
  } catch (err) {
    await grant.release({ state: 'failed', exitCode: null, durationMs: deps.now() - began });
    throw err;
  }
  let failures: TelemetryRecord[] = [];
  const telemetryPath = grant.env[ENV.telemetry];
  if (
    opts.readFailures &&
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

/** An attempt that says something about its step: it was not stopped to run again. */
type EndedAttempt = StepAttempt & { outcome: Exclude<StepAttempt['outcome'], 'requeued'> };

const hasEnded = (attempt: StepAttempt): attempt is EndedAttempt => attempt.outcome !== 'requeued';

const shownOutcome = (outcome: EndedAttempt['outcome']): StepResult['outcome'] =>
  outcome === 'failed-stderr' ? 'failed' : outcome;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One attempt of one step: how long it waited, and what came of it or why it got no grant. */
type Tried = { waitMs: number } & (
  | ({ kind: 'ran' } & Awaited<ReturnType<typeof runUnderGrant>> & { attempt: EndedAttempt })
  | { kind: 'refused'; error: unknown }
);

/** Runs the attempt under a grant from `acquire`; stopped to free memory, under another one. */
async function tryStep(
  step: PlannedStep,
  acquire: () => Promise<Grant>,
  deps: ScheduledRunDeps,
  opts: TryOptions
): Promise<Tried> {
  let waitMs = 0;
  for (;;) {
    const asked = deps.now();
    let grant: Grant;
    try {
      grant = await acquire();
    } catch (error) {
      return { kind: 'refused', error, waitMs: waitMs + deps.now() - asked };
    }
    waitMs += deps.now() - asked;
    const { attempt, ...rest } = await runUnderGrant(step, grant, deps, opts);
    if (hasEnded(attempt)) return { kind: 'ran', waitMs, attempt, ...rest };
    deps.log(`[chreode] ${step.label}: stopped to free memory; it will run again`);
  }
}

/** The result of a step's first attempt. */
function firstResult(step: PlannedStep, tried: Tried): StepResult {
  const ran = tried.kind === 'ran' ? tried.attempt : null;
  return {
    label: step.label,
    outcome: ran === null ? 'interrupted' : shownOutcome(ran.outcome),
    exitCode: ran?.exitCode ?? null,
    durationMs: ran?.durationMs ?? 0,
    waitMs: tried.waitMs,
    rerun: null
  };
}

/** The rerun a first attempt calls for, said in the log; null when its result is final. */
function rerunOf(
  index: number,
  step: PlannedStep,
  tried: Extract<Tried, { kind: 'ran' }>,
  result: StepResult,
  deps: ScheduledRunDeps
): Rerun | null {
  const { attempt, released, failures } = tried;
  const mayBeLoad = attempt.outcome === 'failed' || attempt.outcome === 'timed-out';
  if (!mayBeLoad || !released.coRan || !step.rerun) return null;
  deps.log(
    `[chreode] ${step.label} failed while other work was running; rerunning it after the other steps`
  );
  return { index, step, first: attempt, failures, result };
}

/** Puts what came of a rerun in the step's result. False when the run must start nothing more:
 *  it was interrupted, or no grant can be had. */
function settleRerun(rerun: Rerun, tried: Tried, deps: ScheduledRunDeps): boolean {
  const { step, first, failures, result } = rerun;
  result.waitMs += tried.waitMs;
  if (tried.kind === 'refused') {
    deps.log(
      `[chreode] ${step.label} could not be rerun (${messageOf(tried.error)}); keeping its failure`
    );
    return false;
  }
  const again = tried.attempt;
  const passed = again.outcome === 'passed' || again.outcome === 'allowed-stderr';
  result.rerun = { passed, exitCode: again.exitCode, durationMs: again.durationMs };
  result.outcome = again.outcome === 'passed' ? 'passed-on-rerun' : shownOutcome(again.outcome);
  if (passed) {
    deps.log(`[chreode] ${step.label} passed on the rerun: recorded as a flake`);
    recordFlake(step, first, failures, deps);
  }
  return again.outcome !== 'interrupted';
}

/** Runs `reruns` one at a time, emptying it as each becomes final. */
async function runReruns(
  reruns: Rerun[],
  again: (rerun: Rerun) => Promise<Tried>,
  deps: ScheduledRunDeps
): Promise<void> {
  for (let next = reruns[0], go = true; go && next !== undefined; next = reruns[0]) {
    go = settleRerun(next, await again(next), deps);
    reruns.shift();
    deps.onStep(next.result);
  }
}

/** For each step, the indexes of the planned steps it comes after. */
function aftersOf(steps: readonly PlannedStep[]): number[][] {
  const at = new Map(steps.map((step, index) => [step.label, index]));
  return steps.map((step) => step.after.flatMap((label) => at.get(label) ?? []));
}

/** Every index once, in plan order but each behind those it comes after. */
function inOrder(afters: readonly number[][]): number[] {
  const order = new Set<number>();
  const seen = new Set<number>();
  const visit = (index: number): void => {
    if (seen.has(index)) return;
    seen.add(index);
    afters[index]?.forEach(visit);
    order.add(index);
  };
  afters.forEach((_, index) => visit(index));
  return [...order];
}

const stoppedError = (): SchedulerCancelled => new SchedulerCancelled('the run was cancelled');

/**
 * Runs every step, whatever fails, then once more each that failed beside other work. The steps
 * are asked for at once, each when those it comes `after` have ended; without a scheduler, or
 * inside another grant, they run one at a time. Stops only when it is interrupted or cannot get
 * a grant. `onStep` hears each step once, when its result is final; the results returned are in
 * the order of `steps`.
 *
 * Each attempt has a session of its own with one unit, open only as long as the attempt: a
 * session without a scheduler keeps the machine lock until it is closed, so a run that held one
 * while it waited for another would wait for itself.
 */
export async function runScheduledSteps(
  steps: readonly PlannedStep[],
  deps: ScheduledRunDeps
): Promise<StepResult[]> {
  if (steps.length === 0) return [];
  const signals = deps.signals ?? process;
  const waits = runWaits(
    steps.map((step) => step.label),
    deps.onWait ?? (() => {}),
    deps.log
  );
  const results: (StepResult | undefined)[] = steps.map(() => undefined);
  const reruns: Rerun[] = [];
  const waiting = new Set<Session>();
  /** Whether steps may run at the same time, so that their lines would mix. */
  let keepOutput = false;
  let stopped = false;
  let thrown: { error: unknown } | null = null;

  /** Nothing starts any more: the steps still waiting are refused, those running go on. */
  const stop = (): void => {
    stopped = true;
    for (const session of waiting) session.close().catch(() => {});
  };
  // A signal ends the running steps, which takes a moment; no other may start meanwhile.
  const watched: ScheduledRunDeps = {
    ...deps,
    runStep: async (...args) => {
      const unlisten = onInterrupt(signals, stop);
      try {
        const attempt = await deps.runStep(...args);
        // Nothing starts any more, so a step stopped to run again will not.
        if (stopped && !hasEnded(attempt)) return { ...attempt, outcome: 'interrupted' };
        return attempt;
      } finally {
        unlisten();
      }
    }
  };
  const open = (index: number): Promise<Session> =>
    deps.openSession(steps[index]!, (text) => waits.heard(index, text));

  async function attempt(index: number, number: 1 | 2, opened?: Session): Promise<Tried> {
    if (stopped && opened === undefined) {
      return { kind: 'refused', error: stoppedError(), waitMs: 0 };
    }
    const session = opened ?? (await open(index));
    const acquire = async (): Promise<Grant> => {
      if (stopped) throw stoppedError();
      // A step that was stopped to run again waits once more.
      waits.ended(index);
      waiting.add(session);
      let grant: Grant;
      try {
        grant = await session.acquire(0, { attempt: number, exclusive: false });
      } finally {
        waiting.delete(session);
      }
      if (stopped) {
        await grant.release({ state: 'interrupted', exitCode: null, durationMs: 0 });
        throw stoppedError();
      }
      waits.started(index);
      return grant;
    };
    try {
      return await tryStep(steps[index]!, acquire, watched, {
        readFailures: number === 1,
        keepOutput
      });
    } finally {
      await session.close();
      waits.ended(index);
    }
  }

  /** A step's first attempt, to its result. Never rejects: what it throws stops the run. */
  async function first(index: number, opened?: Session): Promise<void> {
    const step = steps[index]!;
    try {
      const tried = await attempt(index, 1, opened);
      if (tried.kind === 'refused') {
        stop();
        // One interrupted step says that the run is not whole; the others never started.
        if (thrown !== null || results.some((r) => r?.outcome === 'interrupted')) return;
        deps.log(`[chreode] ${messageOf(tried.error)}`);
      }
      const result = firstResult(step, tried);
      results[index] = result;
      if (result.outcome === 'interrupted') stop();
      const rerun = tried.kind === 'ran' ? rerunOf(index, step, tried, result, deps) : null;
      if (rerun !== null) reruns.push(rerun);
      else deps.onStep(result);
    } catch (error) {
      thrown ??= { error };
      stop();
    }
  }

  const afters = aftersOf(steps);
  const [head, ...rest] = inOrder(afters) as [number, ...number[]];
  // Before the others, so that one scheduler is started, not many.
  const opened = await open(head);
  if (opened.mode === 'scheduled') {
    keepOutput = steps.length > 1;
    const ended = new Map([[head, first(head, opened)]]);
    for (const index of rest) {
      const before = (afters[index] ?? []).map((other) => ended.get(other));
      ended.set(
        index,
        Promise.all(before).then(() => first(index))
      );
    }
    await Promise.all(ended.values());
  } else {
    await first(head, opened);
    for (const index of rest) await first(index);
  }

  reruns.sort((a, b) => a.index - b.index);
  try {
    if (!stopped) await runReruns(reruns, ({ index }) => attempt(index, 2), deps);
  } finally {
    // Those that will not be rerun keep their failure.
    for (const { result } of reruns) deps.onStep(result);
  }
  if (thrown !== null) throw (thrown as { error: unknown }).error;
  return results.filter((result) => result !== undefined);
}
