import { committedPaths, isWorktree } from '../git/change-set.js';
import { versionOnlyPaths } from '../git/version-only.js';
import { dependencyChange } from '../packages/change.js';
import { findingsOnlyPaths, type Findings } from '../packages/findings.js';
import type { Exec } from '../run/exec.js';
import type { PlanInput } from './plan.js';

/** All that git says about base..head that a plan depends on. `corrections` are findings not
 *  committed yet. With `full` the plan runs everything, so only the paths are read. */
export function planInput(
  base: string,
  head: string,
  opts: { full: boolean; skip: readonly string[]; corrections?: Findings },
  exec: Exec
): PlanInput {
  const paths = committedPaths(base, head, exec);
  const { full, skip } = opts;
  const versionOnly = full ? [] : versionOnlyPaths(base, head, paths, exec);
  const rest = paths.filter((path) => !versionOnly.includes(path));
  return {
    paths,
    full,
    skip,
    base,
    head,
    isWorktree: isWorktree(exec),
    versionOnly,
    findingsOnly: full ? [] : findingsOnlyPaths(base, head, paths, exec),
    dependencies: full ? null : dependencyChange(base, head, rest, exec, opts.corrections)
  };
}
