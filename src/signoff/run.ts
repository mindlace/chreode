import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ResolvedConfig } from '../config/types.js';
import { ghLedgerDeps } from '../flakes/gh.js';
import type { FlakeLedgerDeps } from '../flakes/ledger.js';
import { FLAKE_LOG_FILE, appendFlakeEvent } from '../flakes/log.js';
import { escalationFailure, runFlakePhase } from '../flakes/phase.js';
import { resolveBase, resolveRef, type BaseInfo } from '../git/change-set.js';
import { mergeBaseBranch } from '../git/merge.js';
import { localCorrections, type Corrections } from '../packages/corrections.js';
import {
  commitFindings,
  FINDINGS_FILE,
  FindingsError,
  parseFindings,
  type Findings
} from '../packages/findings.js';
import {
  addFindings,
  startRecording,
  type NewFindings,
  type Recording
} from '../packages/recording.js';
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
import { planInput } from './changes.js';
import { PlanError, describeSelection, describeSkip, planSignoff, type Plan } from './plan.js';
import { PreconditionError, checkPreconditions, type Preconditions } from './preconditions.js';
import { defaultTailEffects, runTail, type TailEffects } from './tail.js';
import { findWrongSkip, type WrongSkipDeps } from './wrong-skip.js';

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
  /** Findings from wrong skips, kept outside the branch until they can be committed. */
  corrections: Corrections;
  /** After a step failed: the packages of the skips that hid it, or null (see findWrongSkip). */
  findWrongSkip: (label: string) => Promise<string[] | null>;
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
  const open: SignoffDeps['openSession'] = (request) =>
    ctx ? openSession(request, { onWait: ctx.onWait, signal: ctx.signal }) : openSession(request);
  return {
    exec: defaultExec,
    runShell,
    openSession: open,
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
    corrections: localCorrections(config.baseBranch, defaultExec),
    findWrongSkip: (label) =>
      findWrongSkip(config, label, trialDeps(config, opts, env, open, ctx?.signal)),
    writeFile: (path, text) => writeFileSync(path, text),
    log: (m) => console.log(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m)
  };
}

/** Runs a step in another checkout, scheduled like any other. Its flakes are not kept. */
function trialDeps(
  config: ResolvedConfig,
  opts: SignoffOptions,
  env: NodeJS.ProcessEnv,
  open: SignoffDeps['openSession'],
  signal: AbortSignal | undefined
): WrongSkipDeps {
  const log = (m: string) => console.log(m);
  return {
    exec: defaultExec,
    log,
    install: async (cwd) => {
      if (signal?.aborted) return false;
      const command = `cd '${cwd.replaceAll("'", `'\\''`)}' && npm ci`;
      const key = { repo: repoId(defaultExec), label: 'npm ci', variant: '' };
      const ran = await withGrant(
        { origin: 'signoff', unit: { key, cwd, command, holds: [] } },
        env,
        (run) => run(command),
        { openSession: open, runShell, now: Date.now }
      );
      if (ran.kind !== 'resolved') log(`[chreode] ${message(ran.error)}`);
      return ran.kind === 'resolved';
    },
    runStep: async (step, command, { cwd, sha }) => {
      if (signal?.aborted) return null;
      const planned = { ...step, command };
      const session = await open({
        origin: 'signoff',
        units: unitsFor([planned], repoId(defaultExec), cwd)
      });
      try {
        const [result] = await runScheduledSteps([planned], {
          session,
          runStep: stepRunner({
            allowStderr: opts.allowStderr,
            allowlist: config.stderrAllowlist,
            env: { ...env, CHREODE_HEAD: sha, CHREODE_FLAKE_LOG: join(cwd, FLAKE_LOG_FILE) },
            cwd
          }),
          readTelemetry,
          appendFlake: null,
          sha,
          now: Date.now,
          log,
          onStep: () => {}
        });
        if (result === undefined || result.outcome === 'interrupted') return null;
        return passes(result);
      } finally {
        await session.close();
      }
    }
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
  if (plan.packages !== null) {
    log(`[chreode] changed packages: ${plan.packages.changed.join(', ') || '(none)'}`);
    for (const { label } of plan.steps) {
      const by = plan.packages.steps[label];
      if (by !== undefined) log(`[chreode] running ${label} (${describeSelection(by)})`);
    }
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

/** After `label` failed: if skipping it hid the problem, keep its map entry corrected. */
async function reconsiderSkips(
  config: ResolvedConfig,
  label: string,
  d: SignoffDeps
): Promise<void> {
  try {
    const names = await d.findWrongSkip(label);
    if (names === null) return;
    if (config.steps.find((s) => s.label === label)?.packages !== undefined) {
      d.log(`[chreode] add to the \`packages\` of ${label} in the config: ${names.join(', ')}`);
      return;
    }
    d.corrections.add({ [label]: names });
    d.log(
      `[chreode] from now on ${label} runs when these change: ${names.join(', ')}. ` +
        `The next signoff that passes commits this to ${FINDINGS_FILE}.`
    );
  } catch (err) {
    d.warn(`[chreode] could not check whether an earlier skip was wrong: ${message(err)}`);
  }
}

/** `findings` plus the corrections HEAD's findings file does not have yet. */
function withCorrections(
  findings: NewFindings | null,
  corrections: Findings,
  config: ResolvedConfig,
  head: string,
  exec: Exec
): NewFindings | null {
  const mine = Object.fromEntries(
    Object.entries(corrections).filter(([label]) => config.steps.some((s) => s.label === label))
  );
  if (Object.keys(mine).length === 0) return findings;
  let current: Findings;
  try {
    current = parseFindings(exec('git', ['show', `${head}:${FINDINGS_FILE}`]));
  } catch {
    return findings; // This branch does not record.
  }
  return addFindings(findings, current, mine);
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
  const corrections = d.corrections.read();
  const input = planInput(base, head, { full: opts.full, skip: opts.skip, corrections }, d.exec);
  let plan: Plan;
  try {
    plan = planSignoff(config, input);
  } catch (err) {
    if (err instanceof PlanError) {
      d.error(`[chreode] ${err.message}`);
      return { exitCode: 1, steps: [] };
    }
    throw err;
  }
  printPlan(plan, { base, head, paths: input.paths, full: opts.full }, d.log);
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
  if (
    (last?.outcome === 'failed' || last?.outcome === 'timed-out') &&
    ctx?.signal.aborted !== true
  ) {
    await reconsiderSkips(config, last.label, d);
  }
  if (stepsFailed || escalated) return { exitCode: 1, steps: results };

  findings = withCorrections(findings, corrections, config, head, d.exec);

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
