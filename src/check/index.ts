import { resolve } from 'node:path';
import type { ResolvedConfig } from '../config/types.js';
import { FLAKE_LOG_FILE, appendFlakeEvent, type FlakeEvent } from '../flakes/log.js';
import { committedPaths, isWorktree, resolveRef } from '../git/change-set.js';
import { resolveCheckBase, writeCheckNote } from '../git/check-note.js';
import { versionOnlyPaths } from '../git/version-only.js';
import { defaultExec, type Exec } from '../run/exec.js';
import { runScheduledSteps, stepRunner, unitsFor } from '../run/scheduled.js';
import { openSession } from '../scheduler/client/index.js';
import {
  repoId,
  type CheckFlags,
  type CommandFn,
  type RunContext,
  type RunReport,
  type SessionDeps,
  type StepResult,
  type TelemetryRecord
} from '../scheduler/contract/index.js';
import { commandDeps, runsInline, submitAndWatch, type CommandDeps } from '../signoff/command.js';
import { passRecorder, passStore, passedSince } from '../signoff/passes.js';
import { PlanError, planSignoff, type Plan } from '../signoff/plan.js';
import { printPlan } from '../signoff/run.js';
import { readTelemetry } from '../telemetry/index.js';

export interface CheckOptions {
  full: boolean;
  allowStderr: boolean;
  base: string | null;
  skip: string[];
}

export interface CheckDeps {
  exec: Exec;
  openSession: typeof openSession;
  unitsFor: typeof unitsFor;
  runScheduledSteps: typeof runScheduledSteps;
  stepRunner: typeof stepRunner;
  readTelemetry: (path: string) => TelemetryRecord[];
  appendFlake: (event: FlakeEvent, logPath: string) => void;
  repo: () => string;
  cwd: () => string;
  now: () => number;
  flakeLog: string;
  log: (m: string) => void;
  error: (m: string) => void;
}

function defaultDeps(): CheckDeps {
  return {
    exec: defaultExec,
    openSession,
    unitsFor,
    runScheduledSteps,
    stepRunner,
    readTelemetry,
    appendFlake: appendFlakeEvent,
    repo: () => repoId(defaultExec),
    cwd: process.cwd,
    now: Date.now,
    // The CLI has already chdir'd to the repo root.
    flakeLog: resolve(FLAKE_LOG_FILE),
    log: (m) => console.log(m),
    error: (m) => console.error(m)
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const PASSES: ReadonlySet<StepResult['outcome']> = new Set([
  'passed',
  'allowed-stderr',
  'passed-on-rerun'
]);

/** Why the checkout no longer matches `head`, or null when it is clean and unmoved. */
function checkoutChange(head: string, exec: Exec): string | null {
  if (exec('git', ['status', '--porcelain']).trim() !== '') return 'the working tree is dirty';
  const now = exec('git', ['rev-parse', 'HEAD']).trim();
  return now !== head ? `HEAD moved to ${now}` : null;
}

/** The reason the check cannot run, or null when the tree is clean, on a branch, and the flake
 *  log is ignored (when flakes are configured). */
function preconditionFailure(config: ResolvedConfig, exec: Exec): string | null {
  if (exec('git', ['status', '--porcelain']).trim() !== '') {
    return 'working tree is dirty; commit or stash before checking';
  }
  try {
    exec('git', ['symbolic-ref', '-q', '--short', 'HEAD']);
  } catch {
    return 'HEAD is detached; check out a branch before checking';
  }
  if (config.flakes !== null) {
    try {
      exec('git', ['check-ignore', '-q', FLAKE_LOG_FILE]);
    } catch {
      return (
        '`flakes` is configured but .chreode/ is not gitignored (the flake log would dirty ' +
        'the tree); add the line `.chreode/` to .gitignore'
      );
    }
  }
  return null;
}

export async function runCheck(
  loadConfig: () => Promise<ResolvedConfig>,
  opts: CheckOptions,
  overrides: Partial<CheckDeps> = {},
  ctx?: RunContext
): Promise<RunReport> {
  const config = await loadConfig();
  const d: CheckDeps = { ...defaultDeps(), ...overrides };
  const fail = (steps: StepResult[] = []): RunReport => ({ exitCode: 1, steps });

  // 1. Preconditions
  const refusal = preconditionFailure(config, d.exec);
  if (refusal !== null) {
    d.error(`[chreode] ${refusal}`);
    return fail();
  }

  // 2. Resolve the base
  const head = d.exec('git', ['rev-parse', 'HEAD']).trim();
  let base: string;
  try {
    base =
      opts.base !== null
        ? resolveRef(opts.base, d.exec)
        : resolveCheckBase(config.baseBranch, d.exec).base;
  } catch (err) {
    d.error(`[chreode] cannot find the base: ${message(err)}`);
    return fail();
  }

  // 3. Nothing to check
  if (!opts.full && base === head) {
    d.log(`[chreode] nothing to check: ${base} is HEAD`);
    return { exitCode: 0, steps: [] };
  }

  // 4. Plan
  const passes = passStore(d.exec, d.log);
  const paths = committedPaths(base, head, d.exec);
  let plan: Plan;
  try {
    plan = planSignoff(config, {
      paths,
      full: opts.full,
      skip: opts.skip,
      base,
      head,
      isWorktree: isWorktree(d.exec),
      versionOnly: opts.full ? [] : versionOnlyPaths(base, head, paths, d.exec),
      ...(opts.full || opts.base !== null
        ? {}
        : { passedSince: passedSince(passes, { head, now: d.now(), exec: d.exec }) })
    });
  } catch (err) {
    if (err instanceof PlanError) {
      d.error(`[chreode] ${err.message}`);
      return fail();
    }
    throw err;
  }
  printPlan(plan, { base, head, paths, full: opts.full }, d.log);

  // 5. Run
  let results: StepResult[] = [];
  if (plan.steps.length > 0) {
    const env = { ...process.env, CHREODE_HEAD: head, CHREODE_FLAKE_LOG: d.flakeLog };
    const sessionDeps: Partial<SessionDeps> = { log: d.log };
    if (ctx !== undefined) {
      sessionDeps.onWait = ctx.onWait;
      sessionDeps.signal = ctx.signal;
    }
    const units = d.unitsFor(plan.steps, d.repo(), d.cwd());
    const recordPass = passRecorder(passes, plan.steps, { head, now: d.now, exec: d.exec });
    const session = await d.openSession({ origin: 'check', units }, sessionDeps);
    try {
      results = await d.runScheduledSteps(plan.steps, {
        session,
        runStep: d.stepRunner({
          allowStderr: opts.allowStderr,
          allowlist: config.stderrAllowlist,
          env
        }),
        readTelemetry: d.readTelemetry,
        appendFlake: config.flakes !== null ? (event) => d.appendFlake(event, d.flakeLog) : null,
        sha: head,
        now: d.now,
        log: d.log,
        onStep: (result) => {
          recordPass(result);
          ctx?.onStep(result);
        }
      });
    } finally {
      await session.close();
    }
  }

  // 6. A failed step
  const last = results[results.length - 1];
  if (last !== undefined && !PASSES.has(last.outcome)) return fail(results);

  // 7. What was tested must be exactly HEAD
  const changed = checkoutChange(head, d.exec);
  if (changed !== null) {
    d.error(
      `[chreode] the steps changed the checkout (${changed}); commit the change and re-run check.`
    );
    return fail(results);
  }

  // 8. Cancelled
  if (ctx?.signal.aborted) return fail(results);

  // 9. The note
  const withheld: string[] = [];
  if (plan.skippedByFlag.length > 0) withheld.push('--skip');
  if (results.some((r) => r.outcome === 'allowed-stderr')) withheld.push('--allow-stderr');
  if (withheld.length > 0) {
    d.log(`[chreode] check passed at ${head}; no note written (${withheld.join(', ')})`);
  } else {
    writeCheckNote(head, plan.covered, d.exec);
    d.log(`[chreode] check passed at ${head}`);
  }
  return { exitCode: 0, steps: results };
}

export interface CheckCommandDeps extends CommandDeps {
  runCheck: typeof runCheck;
}

export const checkCommand: CommandFn<CheckFlags, CheckCommandDeps> = async (flags, ctx, deps) => {
  const d: CheckCommandDeps = { ...commandDeps(deps), runCheck, ...deps };
  if (!runsInline(flags, ctx, d.env)) {
    const outcome = await submitAndWatch('check', flags, d);
    if (outcome !== 'inline') return outcome;
  }
  const options: CheckOptions = {
    full: flags.full ?? false,
    allowStderr: flags.allowStderr ?? false,
    base: flags.base ?? null,
    skip: flags.skip ?? []
  };
  const report = await d.runCheck(d.loadConfig(flags.config), options, {}, ctx ?? undefined);
  if (flags.json === true && ctx === null) d.io.stdout.write(JSON.stringify(report) + '\n');
  return report.exitCode;
};
