import { isDeepStrictEqual } from 'node:util';
import type { Exec } from '../run/exec.js';
import { FINDINGS_FILE, parseFindings, unionFindings, type Findings } from './findings.js';
import { LOCKFILE, parseLockfile, type LockPackages } from './lockfile.js';

export const PACKAGE_JSON = 'package.json';

const SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies'
] as const;

type Json = Record<string, unknown>;

/** A change to nothing but npm dependencies, with what is recorded about each step. */
export interface DependencyChange {
  /** The changed files it explains: package.json, the lockfile, or both. */
  paths: string[];
  before: LockPackages;
  after: LockPackages;
  /** Lockfile keys added, removed or different in any field. */
  changed: string[];
  /** Direct dependencies added, removed or moved between sections. */
  moved: string[];
  /** The base commit's findings: they alone can excuse a step. */
  recorded: Findings;
  /** Findings from anywhere else (HEAD, corrections not yet committed): these can only add. */
  extra: Findings;
}

/** `doc` without its dependency sections, and those sections with absent ones made empty. */
function split(doc: Json): { sections: Record<string, Json>; rest: Json } {
  const rest = { ...doc };
  const sections: Record<string, Json> = {};
  for (const name of SECTIONS) {
    sections[name] = (doc[name] as Json | undefined) ?? {};
    delete rest[name];
  }
  return { sections, rest };
}

interface Side {
  packages: LockPackages;
  sections: Record<string, Json>;
  /** All of both files that is not about dependencies. */
  rest: unknown;
}

function readSide(rev: string, exec: Exec): Side {
  const at = (path: string) => exec('git', ['show', `${rev}:${path}`]);
  const manifest = split(JSON.parse(at(PACKAGE_JSON)) as Json);
  const text = at(LOCKFILE);
  const packages = parseLockfile(text);
  // lockfileVersion 2 repeats `packages` in an older form under `dependencies`.
  const { packages: _p, dependencies: _d, ...lockRest } = JSON.parse(text) as Json;
  const root = split(packages[''] as Json);
  if (!isDeepStrictEqual(root.sections, manifest.sections)) {
    throw new Error(`${LOCKFILE} is out of step with ${PACKAGE_JSON}`);
  }
  return { packages, sections: manifest.sections, rest: [manifest.rest, lockRest, root.rest] };
}

export function changedKeys(before: LockPackages, after: LockPackages): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => key !== '' && !isDeepStrictEqual(before[key], after[key]))
    .sort();
}

/**
 * How dependencies changed from `base` to `head`, or null when steps cannot be chosen by it:
 * neither package file changed, one changed in some other way (a script, an override, a
 * version), the base commit has no findings, or a file is not one this can read. The caller
 * then treats the paths as ordinary changes.
 */
export function dependencyChange(
  base: string,
  head: string,
  paths: readonly string[],
  exec: Exec,
  corrections: Findings = {}
): DependencyChange | null {
  const mine = paths.filter((path) => path === PACKAGE_JSON || path === LOCKFILE);
  if (mine.length === 0) return null;
  try {
    const findings = (rev: string) =>
      parseFindings(exec('git', ['show', `${rev}:${FINDINGS_FILE}`]));
    const recorded = findings(base);
    const a = readSide(base, exec);
    const b = readSide(head, exec);
    if (!isDeepStrictEqual(a.rest, b.rest)) return null;
    const moved = SECTIONS.flatMap((name) => {
      const [was, is] = [a.sections[name] ?? {}, b.sections[name] ?? {}];
      return [...Object.keys(was), ...Object.keys(is)].filter((dep) => !(dep in was && dep in is));
    });
    return {
      paths: mine,
      before: a.packages,
      after: b.packages,
      changed: changedKeys(a.packages, b.packages),
      moved: [...new Set(moved)].sort(),
      recorded,
      extra: unionFindings(findings(head), corrections)
    };
  } catch {
    return null;
  }
}
