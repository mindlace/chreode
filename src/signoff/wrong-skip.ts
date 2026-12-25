import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResolvedConfig, ResolvedStep } from '../config/types.js';
import { committedPaths, resolveBase } from '../git/change-set.js';
import { PACKAGE_JSON } from '../packages/change.js';
import { LOCKFILE } from '../packages/lockfile.js';
import { lines, type Exec } from '../run/exec.js';
import { planInput } from './changes.js';
import { planSignoff } from './plan.js';

/** How far back to look for the last commit that ran the step. */
const MAX_COMMITS = 200;

/** A commit whose dependency change did not run the step. */
export interface SuspectSkip {
  sha: string;
  /** The packages it changed. */
  names: string[];
}

/** What one commit, compared with its first parent, did about the step. */
function verdict(
  config: ResolvedConfig,
  label: string,
  sha: string,
  exec: Exec
): 'ran' | 'irrelevant' | SuspectSkip {
  let plan;
  try {
    plan = planSignoff(config, planInput(`${sha}^`, sha, { full: false, skip: [] }, exec));
  } catch {
    return 'ran'; // The root commit, a shallow clone's edge, or a config that cannot plan it.
  }
  if (plan.steps.some((step) => step.label === label)) return 'ran';
  const skipped = plan.skipped.find((step) => step.label === label);
  if (skipped?.reason.kind === 'superseded') return 'ran';
  return plan.packages === null ? 'irrelevant' : { sha, names: plan.packages.changed };
}

/** The suspects among `shas` (newest first) up to the first commit that ran the step. */
function walk(
  config: ResolvedConfig,
  label: string,
  shas: readonly string[],
  exec: Exec
): { suspects: SuspectSkip[]; ranAt: string | null } {
  const suspects: SuspectSkip[] = [];
  for (const sha of shas) {
    const found = verdict(config, label, sha, exec);
    if (found === 'ran') return { suspects, ranAt: sha };
    if (found !== 'irrelevant') suspects.push(found);
  }
  return { suspects, ranAt: null };
}

/**
 * The dependency changes this step was skipped for since it last ran, newest first: on this
 * branch in what is already signed off, and on the base branch in what this one contains.
 * Each commit is judged by today's config and the findings of its own time.
 */
export function suspectSkips(
  config: ResolvedConfig,
  label: string,
  exec: Exec
): { onBranch: SuspectSkip[]; onBase: SuspectSkip[]; fork: string } {
  const upstream = `origin/${config.baseBranch}`;
  const fork = exec('git', ['merge-base', 'HEAD', upstream]).trim();
  const list = (tip: string, until: string | null) =>
    lines(
      exec('git', [
        'rev-list',
        '--first-parent',
        `--max-count=${MAX_COMMITS}`,
        tip,
        ...(until !== null ? [`^${until}`] : [])
      ])
    );
  const { base, source } = resolveBase(config.baseBranch, exec);
  const branch =
    source === 'note'
      ? walk(config, label, list(base, upstream), exec)
      : { suspects: [], ranAt: null };
  // Whatever this branch had merged when the step ran on it was tested then.
  const since =
    branch.ranAt !== null ? exec('git', ['merge-base', branch.ranAt, upstream]).trim() : null;
  return {
    onBranch: branch.suspects,
    onBase: walk(config, label, list(fork, since), exec).suspects,
    fork
  };
}

export interface WrongSkipDeps {
  exec: Exec;
  /** `npm ci` in `cwd`; false when it failed. */
  install: (cwd: string) => Promise<boolean>;
  /** Run the step's command in `cwd` with `sha` checked out there. Null when it did not get to
   *  finish. */
  runStep: (
    step: ResolvedStep,
    command: string,
    where: { cwd: string; sha: string }
  ) => Promise<boolean | null>;
  log: (m: string) => void;
}

/** Check out `sha` in a temporary worktree for the length of `body`. */
async function inWorktree<T>(
  sha: string,
  exec: Exec,
  body: (cwd: string) => Promise<T>
): Promise<T> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'chreode-skip-'));
  const cwd = join(dir, 'tree');
  try {
    const add = ['worktree', 'add', '--quiet', '--detach', cwd, sha];
    exec('git', ['-c', 'core.hooksPath=/dev/null', ...add]);
    return await body(cwd);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    exec('git', ['worktree', 'prune']);
  }
}

/**
 * A step failed: find out whether a dependency change it was skipped for broke it earlier.
 * That is so when the step fails with the packages of now and passes, on the same code, with
 * those from before the skips. Returns the packages that changed in those skips, or null.
 */
export async function findWrongSkip(
  config: ResolvedConfig,
  label: string,
  deps: WrongSkipDeps
): Promise<string[] | null> {
  const { exec, log } = deps;
  const step = config.steps.find((s) => s.label === label);
  if (step === undefined) return null;
  const { onBranch, onBase, fork } = suspectSkips(config, label, exec);
  if (onBranch.length + onBase.length === 0) return null;
  log(`\n[chreode] since ${label} last ran, it was skipped for these package changes:`);
  for (const { sha, names } of [...onBranch, ...onBase]) {
    log(`  ${sha.slice(0, 7)}: ${names.join(', ')}`);
  }

  /** Whether the step passes on `sha`, with the package files of `packagesOf` if given. */
  const passes = async (
    cwd: string,
    sha: string,
    since: string,
    packagesOf: string | null
  ): Promise<boolean | null> => {
    if (packagesOf !== null) {
      for (const file of [PACKAGE_JSON, LOCKFILE]) {
        writeFileSync(join(cwd, file), exec('git', ['show', `${packagesOf}:${file}`]));
      }
    }
    if (!(await deps.install(cwd))) return null;
    const command =
      typeof step.run === 'function'
        ? step.run({
            base: since,
            head: sha,
            paths: committedPaths(since, sha, exec),
            triggers: step.when,
            isWorktree: true
          })
        : step.run;
    return deps.runStep(step, command, { cwd, sha });
  };
  const confirmed = (skips: readonly SuspectSkip[]): string[] => {
    log(`[chreode] ${label} passes with the packages from before those changes: a skip was wrong`);
    return [...new Set(skips.flatMap((skip) => skip.names))].sort();
  };

  const firstOnBranch = onBranch.at(-1);
  if (firstOnBranch !== undefined) {
    const before = `${firstOnBranch.sha}^`;
    const head = exec('git', ['rev-parse', 'HEAD']).trim();
    log(`[chreode] trying ${label} on this branch with the packages from before those changes`);
    const ok = await inWorktree(head, exec, (cwd) => passes(cwd, head, before, before));
    if (ok === null) return null;
    if (ok) return confirmed(onBranch);
  }

  const firstOnBase = onBase.at(-1);
  if (firstOnBase !== undefined) {
    const before = `${firstOnBase.sha}^`;
    return inWorktree(fork, exec, async (cwd) => {
      log(`[chreode] trying ${label} on ${config.baseBranch} (${fork.slice(0, 7)})`);
      const now = await passes(cwd, fork, before, null);
      if (now === null) return null;
      if (now) {
        log(`[chreode] ${label} passes on ${config.baseBranch}: the failure is this branch's own`);
        return null;
      }
      log(`[chreode] trying ${label} there with the packages from before those changes`);
      if ((await passes(cwd, fork, before, before)) === true) return confirmed(onBase);
      log(`[chreode] ${label} does not pass with them either: the skips stand`);
      return null;
    });
  }
  log(`[chreode] ${label} does not pass with them either: the skips stand`);
  return null;
}
