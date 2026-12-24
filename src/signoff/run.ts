import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ResolvedConfig } from '../config/types.js';
import { ghLedgerDeps } from '../flakes/gh.js';
import type { FlakeLedgerDeps } from '../flakes/ledger.js';
import { FLAKE_LOG_FILE, appendFlakeEvent } from '../flakes/log.js';
import { escalationFailure, runFlakePhase } from '../flakes/phase.js';
import {
  committedPaths,
  isWorktree,
  resolveBase,
  resolveRef,
  type BaseInfo
} from '../git/change-set.js';
import { mergeBaseBranch } from '../git/merge.js';
import { versionOnlyPaths } from '../git/version-only.js';
import { commitFindings, findingsOnlyPaths, FindingsError } from '../packages/findings.js';
import { startRecording, type NewFindings, type Recording } from '../packages/recording.js';
import { repoInfo, type RepoInfo } from '../github/status.js';
import { defaultExec, runShell, type Exec } from '../run/exec.js';
import { withGrant } from '../run/granted.js';
import { runScheduledSteps, stepRunner, unitsFor } from '../run/scheduled.js';
import { openSession } from '../scheduler/client/index.js';
import {
  repoId,
  type RequestSpec,
  type RunContext,
  type RunReport,
  type ScheduledRunDeps,
  type Session,
  type StepResult
} from '../scheduler/contract/index.js';
import { readTelemetry } from '../telemetry/index.js';
import { PlanError, describeSkip, planSignoff, type Plan } from './plan.js';
import { PreconditionError, checkPreconditions, type Preconditions } from './preconditions.js';
import { defaultTailEffects, runTail, type TailEffects } from './tail.js';

export interface SignoffOptions {
  full: boolean;
  dryRun: boolean;
  noMerge: boolean;
  noPush: boolean;
  allowStderr: boolean;
  base: string | null;
  skip: string[];
}

export interface SignoffDeps {
  exec: Exec;
  /** Runs afterMerge under its grant. */
  runShell: typeof runShell;
  openSession: (request: Pick<RequestSpec, 'origin' | 'units'>) => Promise<Session>;
  runStep: ScheduledRunDeps['runStep'];
  readTelemetry: ScheduledRunDeps['readTelemetry'];
  repo: () => string;
  cwd: () => string;
  now: () => number;
  tail: TailEffects;
  /** Files, bumps and lists flake issues. */
  ledger: FlakeLedgerDeps;
  /** Absolute path of the flake log; steps see it as CHREODE_FLAKE_LOG. */
  flakeLog: string;
  /** Starts recording the packages steps use; null when the repo does not record. */
  startRecording: (cwd: string, warn: (m: string) => void) => Recording | null;
  writeFile: (path: string, text: string) => void;
  log: (m: string) => void;
  warn: (m: string) => void;
  error: (m: string) => void;
}

/** The environment of signoff's children, which can detect the gate (e.g. to quiet
 *  build-tool stderr) via CHREODE_SIGNOFF=1. */
function signoffEnv(stepEnv: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, CHREODE_SIGNOFF: '1', ...stepEnv };
}

function defaultDeps(
  config: ResolvedConfig,
  opts: SignoffOptions,
  stepEnv: NodeJS.ProcessEnv = {},
  ctx?: RunContext
): SignoffDeps {
  const env = signoffEnv(stepEnv);
  let repo: RepoInfo | null = null;
  const getRepo = () => (repo ??= repoInfo(defaultExec));
  return {
    exec: defaultExec,
    runShell,
    openSession: (request) =>
      ctx ? openSession(request, { onWait: ctx.onWait, signal: ctx.signal }) : openSession(request),
    runStep: stepRunner({
      allowStderr: opts.allowStderr,
      allowlist: config.stderrAllowlist,
      env
    }),
    readTelemetry,
    repo: () => repoId(defaultExec),
    // The CLI has already chdir'd to the repo root.
    cwd: () => process.cwd(),
    now: Date.now,
    tail: defaultTailEffects(getRepo, config.statusContext),
    ledger: ghLedgerDeps(defaultExec),
    // The CLI has already chdir'd to the repo root.
    flakeLog: resolve(FLAKE_LOG_FILE),
    startRecording,
    writeFile: (path, text) => writeFileSync(path, text),
    log: (m) => console.log(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m)
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Why the checkout no longer matches `head`, or null when it is clean and unmoved. */
function checkoutChange(head: string, exec: Exec): string | null {
  if (exec('git', ['status', '--porcelain']).trim() !== '') return 'the working tree is dirty';
  const now = exec('git', ['rev-parse', 'HEAD']).trim();
  return now !== head ? `HEAD moved to ${now}` : null;
}

export function printPlan(
  plan: Plan,
  where: { base: string; head: string; paths: readonly string[]; full: boolean },
  log: (m: string) => void
): void {
  log(`[chreode] base=${where.base} head=${where.head}${where.full ? ' (--full)' : ''}`);
  log(`[chreode] changed paths (${where.paths.length}):`);
  for (const p of where.paths) log(`  ${p}`);
  if (plan.unmatched.length > 0) {
    log(`[chreode] matched no rule, so every trigger fired: ${plan.unmatched.join(', ')}`);
  }
  if (plan.versionOnly.length > 0) {
    log(`[chreode] version-only: ${plan.versionOnly.join(', ')}`);
  }
  if (plan.findingsOnly.length > 0) {
    log(`[chreode] recorded packages only: ${plan.findingsOnly.join(', ')}`);
  }
  log(`[chreode] triggers: ${plan.triggers.length > 0 ? plan.triggers.join(', ') : '(none)'}`);
  log(
    `[chreode] plan: ${plan.steps.length > 0 ? plan.steps.map((s) => s.label).join(', ') : '(no steps: a no-op signoff)'}`
  );
  for (const { label, reason } of plan.skipped) {
    log(`[chreode] skipping ${label} (${describeSkip(reason)})`);
  }
}

function passes(result: StepResult): boolean {
  return (
    result.outcome === 'passed' ||
    result.outcome === 'allowed-stderr' ||
    result.outcome === 'passed-on-rerun'
  );
}

/** Run steps with the recorder loaded, except those whose packages the config declares. */
function recorded(
  runStep: ScheduledRunDeps['runStep'],
  recording: Recording
): ScheduledRunDeps['runStep'] {
  return (step, env, onSpawn) =>
    runStep(
      step,
      step.packages !== undefined
        ? env
        : { ...env, ...recording.env(step.label, env.NODE_OPTIONS ?? process.env.NODE_OPTIONS) },
      onSpawn
    );
}

function printFindings(findings: NewFindings, sha: string, log: (m: string) => void): void {
  log(`\n[chreode] recorded newly used packages in ${sha}:`);
  for (const [label, names] of Object.entries(findings.added)) {
    log(`  ${label}: ${names.length > 0 ? names.join(', ') : '(none)'}`);
  }
  for (const [label, gaps] of Object.entries(findings.gaps)) {
    log(`[chreode] ${label} may use packages recording cannot see (${gaps.join('; ')})`);
  }
}

/**
 * `loadConfig` is called once up front and again after a merge that changed the branch, so
 * a merge that brings in a new chreode.config.ts is planned and run under that config.
 */
export async function runSignoffReport(
  loadConfig: () => Promise<ResolvedConfig>,
  opts: SignoffOptions,
  overrides: Partial<SignoffDeps> = {},
  ctx?: RunContext
): Promise<RunReport> {
  let config = await loadConfig();
  let d: SignoffDeps = { ...defaultDeps(config, opts, {}, ctx), ...overrides };
  const baseBranch = config.baseBranch;

  // 1. Preconditions
  let pre: Preconditions;
  try {
    pre = checkPreconditions(baseBranch, d.exec, { flakes: config.flakes !== null });
  } catch (err) {
    if (err instanceof PreconditionError) {
      d.error(`[chreode] ${err.message}`);
      return { exitCode: 1, steps: [] };
    }
    throw err;
  }

  // 2. Merge
  const merge = mergeBaseBranch(baseBranch, { noMerge: opts.noMerge }, d.exec, d.warn);
  if (merge.kind === 'conflict') {
    d.error(
      `\n[chreode] merging origin/${baseBranch} hit a conflict. The merge is in progress.\n` +
        `Resolve it, run \`git commit --no-edit\`, then re-run signoff.\n` +
        `To bail out: \`git merge --abort\`.`
    );
    return { exitCode: 1, steps: [] };
  }
  if (merge.kind === 'failed') {
    d.error(`[chreode] merging origin/${baseBranch} failed: ${merge.message}`);
    return { exitCode: 1, steps: [] };
  }
  if (merge.kind === 'merged') {
    d.log(`[chreode] merged origin/${baseBranch} into ${pre.branch}`);
    if (config.afterMerge) {
      d.log(`[chreode] afterMerge: ${config.afterMerge}`);
      const before = d.exec('git', ['rev-parse', 'HEAD']).trim();
      const command = config.afterMerge;
      const ran = await withGrant(
        {
          origin: 'signoff',
          unit: {
            key: { repo: d.repo(), label: 'afterMerge', variant: '' },
            cwd: d.cwd(),
            command,
            holds: []
          }
        },
        signoffEnv(),
        (run) => run(command),
        d
      );
      if (ran.kind === 'refused') {
        d.error(`[chreode] ${message(ran.error)}`);
        return { exitCode: 1, steps: [] };
      }
      if (ran.kind === 'rejected') {
        d.error('[chreode] afterMerge failed');
        return { exitCode: 1, steps: [] };
      }
      const moved = checkoutChange(before, d.exec);
      if (moved) {
        d.error(
          `[chreode] afterMerge changed the checkout (${moved}); commit the change and re-run signoff.`
        );
        return { exitCode: 1, steps: [] };
      }
    }
    // The merge may have changed the config itself: plan under what is now checked out.
    try {
      config = await loadConfig();
    } catch (err) {
      d.error(
        `[chreode] the config merged in from origin/${baseBranch} failed to load: ${message(err)}\n` +
          `Fix it in a commit on this branch, then re-run signoff.`
      );
      return { exitCode: 1, steps: [] };
    }
    d = { ...defaultDeps(config, opts, {}, ctx), ...overrides };
  }

  // 3. Resolve base
  const head = d.exec('git', ['rev-parse', 'HEAD']).trim();
  let base: BaseInfo['base'];
  let source: BaseInfo['source'] | 'flag';
  try {
    if (opts.base !== null) {
      base = resolveRef(opts.base, d.exec);
      source = 'flag';
    } else {
      ({ base, source } = resolveBase(baseBranch, d.exec));
    }
  } catch (err) {
    d.error(`[chreode] could not resolve the base: ${message(err)}`);
    return { exitCode: 1, steps: [] };
  }
  if (!opts.full && base === head) {
    d.log(
      source === 'note'
        ? `[chreode] already signed off at ${head}; nothing to do (--full re-runs everything)`
        : `[chreode] nothing to sign off: ${base} is HEAD`
    );
    return { exitCode: 0, steps: [] };
  }

  // 4. Plan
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
      findingsOnly: opts.full ? [] : findingsOnlyPaths(base, head, paths, d.exec)
    });
  } catch (err) {
    if (err instanceof PlanError) {
      d.error(`[chreode] ${err.message}`);
      return { exitCode: 1, steps: [] };
    }
    throw err;
  }
  printPlan(plan, { base, head, paths, full: opts.full }, d.log);
  if (opts.dryRun) {
    d.log('[chreode] --dry-run: stopping before the run');
    return { exitCode: 0, steps: [] };
  }

  // 5. Run. Steps learn the sha under test and where reporters record flakes.
  d = {
    ...defaultDeps(config, opts, { CHREODE_HEAD: head, CHREODE_FLAKE_LOG: d.flakeLog }, ctx),
    ...overrides
  };
  const results: StepResult[] = [];
  let stepsFailed = false;
  let findings: NewFindings | null = null;
  if (plan.steps.length > 0) {
    let recording: Recording | null;
    try {
      recording = d.startRecording(d.cwd(), d.warn);
    } catch (err) {
      d.error(`[chreode] ${message(err)}`);
      return { exitCode: 1, steps: [] };
    }
    let session: Session;
    try {
      session = await d.openSession({
        origin: 'signoff',
        units: unitsFor(plan.steps, d.repo(), d.cwd())
      });
    } catch (err) {
      recording?.close();
      throw err;
    }
    try {
      await runScheduledSteps(plan.steps, {
        session,
        runStep: recording === null ? d.runStep : recorded(d.runStep, recording),
        readTelemetry: d.readTelemetry,
        appendFlake: config.flakes !== null ? (event) => appendFlakeEvent(event, d.flakeLog) : null,
        sha: head,
        now: d.now,
        log: d.log,
        onStep: (result) => {
          results.push(result);
          ctx?.onStep(result);
        }
      });
      const passed = new Set(results.filter(passes).map((r) => r.label));
      findings =
        recording?.result(
          plan.steps.filter((s) => s.packages === undefined && passed.has(s.label))
        ) ?? null;
    } catch (err) {
      d.error(`[chreode] ${message(err)}`);
      stepsFailed = true;
    } finally {
      recording?.close();
      await session.close();
    }
  }
  const last = results.at(-1);
  if (last !== undefined && !passes(last)) stepsFailed = true;
  const allowedStderr = results.filter((r) => r.outcome === 'allowed-stderr').map((r) => r.label);

  // 6. Flakes: after the steps, passed or failed, so a flake is charged to the run that saw
  //    it. Network, not machine load: the session is already closed.
  let escalated = false;
  if (config.flakes !== null) {
    const outcome = runFlakePhase({
      logPath: d.flakeLog,
      ctx: { branch: pre.branch, sha: head },
      config: config.flakes,
      ledger: d.ledger,
      log: d.log,
      warn: d.warn
    });
    const failure = escalationFailure(outcome, config.flakes);
    if (failure !== undefined) {
      d.error(failure);
      escalated = true;
    }
  }
  if (stepsFailed || escalated) return { exitCode: 1, steps: results };

  // What was tested must be exactly HEAD.
  const changed = checkoutChange(head, d.exec);
  if (changed) {
    d.error(
      `[chreode] the steps changed the checkout (${changed}); ` +
        `commit the change and re-run signoff. Nothing was posted.`
    );
    return { exitCode: 1, steps: results };
  }

  if (ctx?.signal.aborted) {
    d.error('[chreode] signoff was cancelled before the push; nothing was pushed or posted');
    return { exitCode: 1, steps: results };
  }

  // 7. Record what the steps used. The commit differs from the tested one in the findings file
  //    alone, so the pass holds for it. --no-push expects the commit to be on origin already.
  let sha = head;
  if (findings !== null && !opts.noPush) {
    try {
      sha = commitFindings(head, findings.text, d.exec, d.writeFile);
      printFindings(findings, sha, d.log);
    } catch (err) {
      if (err instanceof FindingsError) {
        d.error(`[chreode] ${err.message}. Nothing was pushed or posted.`);
        return { exitCode: 1, steps: results };
      }
      d.warn(`[chreode] could not commit the packages steps use: ${message(err)}`);
      const left = checkoutChange(head, d.exec);
      if (left) {
        d.error(
          `[chreode] that left the checkout changed (${left}). Nothing was pushed or posted.`
        );
        return { exitCode: 1, steps: results };
      }
    }
  }

  // 8. Tail
  try {
    runTail(
      {
        sha,
        ...(sha !== head ? { testedSha: head } : {}),
        signer: pre.signer,
        noPush: opts.noPush,
        ranLabels: plan.steps.map((s) => s.label),
        skippedByFlag: plan.skippedByFlag,
        allowedStderr,
        baseFlag: opts.base,
        context: config.statusContext
      },
      d.tail,
      d.log
    );
  } catch (err) {
    d.error(`[chreode] ${message(err)}`);
    return { exitCode: 1, steps: results };
  }
  return { exitCode: 0, steps: results };
}

export async function runSignoff(
  loadConfig: () => Promise<ResolvedConfig>,
  opts: SignoffOptions,
  overrides: Partial<SignoffDeps> = {}
): Promise<number> {
  return (await runSignoffReport(loadConfig, opts, overrides)).exitCode;
}
