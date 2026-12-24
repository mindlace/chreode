import { committedPaths } from '../git/change-set.js';
import type { Exec } from '../run/exec.js';

/** Repo-relative. Its presence turns recording on; `chreode install` creates it. */
export const FINDINGS_FILE = 'chreode.deps.json';

/** In a step's list: it may use packages that recording cannot see. */
export const ANY_PACKAGE = '*';

/** Step label to the names of the packages it uses (see rootsOf). */
export type Findings = Record<string, string[]>;

export class FindingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FindingsError';
  }
}

export function parseFindings(text: string): Findings {
  const bad = (why: string) => new FindingsError(`${FINDINGS_FILE} ${why}`);
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw bad('is not valid JSON');
  }
  const { version, steps } = (doc ?? {}) as { version?: unknown; steps?: unknown };
  if (version !== 1) throw bad('must have "version": 1');
  if (typeof steps !== 'object' || steps === null || Array.isArray(steps)) {
    throw bad('must have a "steps" object');
  }
  for (const [label, names] of Object.entries(steps)) {
    if (!Array.isArray(names) || !names.every((n) => typeof n === 'string' && n !== '')) {
      throw bad(`: step "${label}" must be an array of package names`);
    }
  }
  return Object.fromEntries(Object.entries(steps as Findings));
}

const sorted = (names: Iterable<string>): string[] => [...new Set(names)].sort();

/** Sorted, one name to a line, so that a change is a small diff. */
export function formatFindings(findings: Findings): string {
  const steps = Object.fromEntries(
    Object.keys(findings)
      .sort()
      .map((label) => [label, sorted(findings[label] ?? [])])
  );
  return `${JSON.stringify({ version: 1, steps }, null, 2)}\n`;
}

/** Every step and name in either. */
export function unionFindings(a: Findings, b: Findings): Findings {
  const labels = new Set([...Object.keys(a), ...Object.keys(b)]);
  return Object.fromEntries(
    [...labels].map((label) => [label, sorted([...(a[label] ?? []), ...(b[label] ?? [])])])
  );
}

/** True when `after` holds every step and name `before` does. */
export function onlyAdds(before: Findings, after: Findings): boolean {
  return Object.entries(before).every(([label, names]) => {
    const now = after[label];
    return now !== undefined && names.every((name) => now.includes(name));
  });
}

/** The findings file, when it is among `paths` and changed only by gaining steps or names (or
 *  by being created). Anything else, a removal above all, is an ordinary change. */
export function findingsOnlyPaths(
  base: string,
  head: string,
  paths: readonly string[],
  exec: Exec
): string[] {
  if (!paths.includes(FINDINGS_FILE)) return [];
  const at = (rev: string) => exec('git', ['show', `${rev}:${FINDINGS_FILE}`]);
  try {
    const after = parseFindings(at(head));
    // Listed apart from the read: a file missing at base is new, but an unreadable one is not.
    const existed = exec('git', ['ls-tree', '--name-only', base, '--', FINDINGS_FILE]).trim();
    const before = existed === '' ? {} : parseFindings(at(base));
    return onlyAdds(before, after) ? [FINDINGS_FILE] : [];
  } catch {
    return [];
  }
}

/**
 * Commit `text` as the findings file on top of `tested` and return the new commit. The pass
 * earned by `tested` is then declared on that commit, so this proves the two differ in nothing
 * else: its only parent is `tested` and the findings file is the only path changed. Throws a
 * FindingsError when that does not hold; any other error means nothing was committed.
 */
export function commitFindings(
  tested: string,
  text: string,
  exec: Exec,
  writeFile: (path: string, text: string) => void
): string {
  try {
    writeFile(FINDINGS_FILE, text);
    // Hooks are off: a hook could change other files, and this commit is chreode's own.
    exec('git', [
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '--quiet',
      '-m',
      'chore: record the packages signoff steps use',
      '--',
      FINDINGS_FILE
    ]);
  } catch (err) {
    exec('git', ['checkout', '--quiet', tested, '--', FINDINGS_FILE]);
    throw err;
  }
  const line = exec('git', ['rev-list', '--parents', '-n', '1', 'HEAD']).trim();
  const [sha = '', ...parents] = line.split(' ');
  const changed = committedPaths(tested, sha, exec);
  const clean = exec('git', ['status', '--porcelain']).trim() === '';
  if (parents.join(' ') !== tested || changed.join('\n') !== FINDINGS_FILE || !clean) {
    throw new FindingsError(
      `the commit recording packages (${sha}) differs from the tested commit ${tested} in more ` +
        `than ${FINDINGS_FILE}`
    );
  }
  return sha;
}
