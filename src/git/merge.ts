import { writeFileSync } from 'node:fs';
import {
  FINDINGS_FILE,
  formatFindings,
  parseFindings,
  unionFindings
} from '../packages/findings.js';
import { defaultExec, type Exec } from '../run/exec.js';

export type MergeOutcome =
  | { kind: 'skipped' }
  | { kind: 'up-to-date' }
  | { kind: 'merged' }
  | { kind: 'conflict' }
  | { kind: 'failed'; message: string };

/** Finish a merge whose only conflict is the findings file by keeping both sides' entries.
 *  False when it is anything more, with the merge left as it was. */
function mergeFindings(exec: Exec, writeFile: (path: string, text: string) => void): boolean {
  let text: string;
  try {
    const unmerged = exec('git', ['diff', '--name-only', '--diff-filter=U']).trim();
    if (unmerged !== FINDINGS_FILE) return false;
    const side = (n: 2 | 3) => parseFindings(exec('git', ['show', `:${n}:${FINDINGS_FILE}`]));
    text = formatFindings(unionFindings(side(2), side(3)));
  } catch {
    return false;
  }
  writeFile(FINDINGS_FILE, text);
  exec('git', ['add', '--', FINDINGS_FILE]);
  exec('git', ['commit', '--no-edit']);
  return true;
}

/**
 * Fold the latest origin/<baseBranch> into the branch so what is signed off is what will
 * land. Merge, never rebase: existing SHAs (and their notes) survive and the push stays a
 * fast-forward. On conflict the merge is left in progress for the user to resolve.
 */
export function mergeBaseBranch(
  baseBranch: string,
  opts: { noMerge: boolean },
  exec: Exec = defaultExec,
  warn: (m: string) => void = (m) => console.warn(m),
  writeFile: (path: string, text: string) => void = (path, text) => writeFileSync(path, text)
): MergeOutcome {
  if (opts.noMerge) return { kind: 'skipped' };
  const upstream = `origin/${baseBranch}`;
  try {
    exec('git', ['fetch', 'origin', baseBranch]);
  } catch (err) {
    warn(
      `[chreode] git fetch origin ${baseBranch} failed (${(err as Error).message.trim()}); ` +
        `continuing with the local view of ${upstream}`
    );
  }
  if (exec('git', ['rev-list', `HEAD..${upstream}`]).trim() === '') return { kind: 'up-to-date' };
  try {
    exec('git', ['merge', '--no-edit', upstream]);
  } catch (err) {
    try {
      exec('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    } catch {
      return { kind: 'failed', message: (err as Error).message.trim() };
    }
    return mergeFindings(exec, writeFile) ? { kind: 'merged' } : { kind: 'conflict' };
  }
  return { kind: 'merged' };
}
