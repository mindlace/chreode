import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Exec } from '../run/exec.js';
import {
  FINDINGS_FILE,
  formatFindings,
  parseFindings,
  unionFindings,
  type Findings
} from './findings.js';

const CORRECTIONS_FILE = 'chreode-corrections.json';

/** `findings` without the names `known` already holds; steps left with none are dropped. */
function withoutKnown(findings: Findings, known: Findings): Findings {
  return Object.fromEntries(
    Object.entries(findings)
      .map(([label, names]): [string, string[]] => [
        label,
        names.filter((name) => !known[label]?.includes(name))
      ])
      .filter(([, names]) => names.length > 0)
  );
}

/**
 * Findings a failed signoff made, which it could not commit. They live in the git directory
 * shared by every worktree, and signoffs apply them until the base branch has them.
 */
export interface Corrections {
  read(): Findings;
  add(findings: Findings): void;
}

export function localCorrections(baseBranch: string, exec: Exec): Corrections {
  const file = () =>
    join(
      exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(),
      CORRECTIONS_FILE
    );
  const read = (): Findings => {
    let mine: Findings;
    try {
      mine = parseFindings(readFileSync(file(), 'utf8'));
    } catch {
      return {}; // None yet, or not ours to read: a wrong skip can be found again.
    }
    try {
      const landed = exec('git', ['show', `origin/${baseBranch}:${FINDINGS_FILE}`]);
      return withoutKnown(mine, parseFindings(landed));
    } catch {
      return mine;
    }
  };
  return {
    read,
    add: (findings) => writeFileSync(file(), formatFindings(unionFindings(read(), findings)))
  };
}
