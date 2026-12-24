export const LOCKFILE = 'package-lock.json';

type Names = Record<string, unknown>;

export interface LockEntry {
  link?: boolean;
  dependencies?: Names;
  devDependencies?: Names;
  optionalDependencies?: Names;
  peerDependencies?: Names;
}

/** The lockfile's `packages`: install path (`''` for the repo itself) to entry. */
export type LockPackages = Record<string, LockEntry>;

export class LockfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockfileError';
  }
}

/** Parse an npm lockfile that recording can work with, or throw saying why it cannot. */
export function parseLockfile(text: string): LockPackages {
  let doc: { packages?: unknown } | null;
  try {
    doc = JSON.parse(text) as typeof doc;
  } catch {
    throw new LockfileError(`${LOCKFILE} is not valid JSON`);
  }
  const packages = doc?.packages as LockPackages | undefined;
  if (typeof packages !== 'object' || packages === null || !packages['']) {
    throw new LockfileError(`${LOCKFILE} has no \`packages\` (lockfileVersion 2 or later needed)`);
  }
  if (Object.values(packages).some((entry) => entry.link === true)) {
    throw new LockfileError('workspaces and linked packages are not supported');
  }
  return packages;
}

/** Where `name` resolves from the package installed at `from`: the nearest node_modules up. */
export function resolvePackage(packages: LockPackages, from: string, name: string): string | null {
  let at = from;
  for (;;) {
    const key = `${at === '' ? '' : `${at}/`}node_modules/${name}`;
    if (packages[key]) return key;
    if (at === '') return null;
    const up = at.lastIndexOf('/node_modules/');
    at = up === -1 ? '' : at.slice(0, up);
  }
}

/** `key` and every package it can reach. Peers and optional packages count: a package can load
 *  whichever of them is installed. */
export function closure(packages: LockPackages, key: string): Set<string> {
  const seen = new Set<string>();
  const queue = [key];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    const entry = packages[at];
    if (!entry || seen.has(at)) continue;
    seen.add(at);
    for (const name of Object.keys({
      ...entry.dependencies,
      ...entry.optionalDependencies,
      ...entry.peerDependencies
    })) {
      const next = resolvePackage(packages, at, name);
      if (next !== null) queue.push(next);
    }
  }
  return seen;
}

/** The direct dependencies of the repo, as names. */
export function directDependencies(packages: LockPackages): string[] {
  const top = packages[''];
  return Object.keys({
    ...top?.dependencies,
    ...top?.devDependencies,
    ...top?.optionalDependencies,
    ...top?.peerDependencies
  });
}

const PREFIX = 'node_modules/';

/**
 * The fewest names that stand for the packages a step opened: every direct dependency among
 * them, plus any other package those do not reach. A package missing from the lockfile is
 * dropped, since no lockfile change can alter it. A name is its install path without the
 * leading `node_modules/`, so a direct dependency is just its package name.
 */
export function rootsOf(packages: LockPackages, opened: Iterable<string>): string[] {
  const keys = new Set([...opened].filter((key) => packages[key] !== undefined));
  const roots = directDependencies(packages)
    .map((name) => PREFIX + name)
    .filter((key) => keys.has(key));
  const covered = new Set(roots.flatMap((key) => [...closure(packages, key)]));
  const rest = [...keys].filter((key) => !covered.has(key));
  return [...roots, ...rest].map((key) => key.slice(PREFIX.length)).sort();
}
