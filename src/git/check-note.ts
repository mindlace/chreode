import { lines, type Exec } from '../run/exec.js';
import { hasNote } from './change-set.js';

/** Passed checks are recorded as notes under refs/notes/chreode-check. */
export const CHECK_NOTES_REF = 'chreode-check';

function hasCheckNote(sha: string, exec: Exec): boolean {
  try {
    exec('git', ['notes', `--ref=${CHECK_NOTES_REF}`, 'show', sha]);
    return true;
  } catch {
    return false;
  }
}

/** The nearest commit on this branch (not on origin/<baseBranch>) carrying a check note or a
 *  signoff note; else the merge-base with origin/<baseBranch>. A failing rev-list or
 *  merge-base throws. */
export function resolveCheckBase(
  baseBranch: string,
  exec: Exec
): { base: string; source: 'check-note' | 'note' | 'merge-base' } {
  const upstream = `origin/${baseBranch}`;
  for (const sha of lines(exec('git', ['rev-list', '--topo-order', 'HEAD', `^${upstream}`]))) {
    if (hasCheckNote(sha, exec)) return { base: sha, source: 'check-note' };
    if (hasNote(sha, exec)) return { base: sha, source: 'note' };
  }
  return { base: exec('git', ['merge-base', 'HEAD', upstream]).trim(), source: 'merge-base' };
}

export function writeCheckNote(sha: string, ranLabels: readonly string[], exec: Exec): void {
  const summary = ranLabels.length > 0 ? ranLabels.join(' ') : 'no-op';
  exec('git', ['notes', `--ref=${CHECK_NOTES_REF}`, 'add', '-f', '-m', summary, sha]);
}
