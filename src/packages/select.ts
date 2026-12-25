import type { DependencyChange } from './change.js';
import { ANY_PACKAGE } from './findings.js';
import { closure, rootsOf } from './lockfile.js';

/** Why a dependency change runs a step. */
export type SelectedBy =
  /** These of its packages changed, themselves or through something they depend on. */
  | { kind: 'uses'; names: string[] }
  | { kind: 'unwatched' }
  | { kind: 'unrecorded' }
  /** The change cannot be tied to steps, so every step that uses packages runs. */
  | { kind: 'unknown-change'; why: string };

export interface Selection {
  /** The packages that changed, as names (see rootsOf). */
  changed: string[];
  /** Step label to why it runs; a step that is absent need not. */
  steps: Record<string, SelectedBy>;
}

/** What changed, by the fewest names. A removed package is named from the older lockfile. */
export function changedNames(
  change: Pick<DependencyChange, 'before' | 'after' | 'changed'>
): string[] {
  const { before, after, changed } = change;
  const gone = changed.filter((key) => after[key] === undefined);
  return [...new Set([...rootsOf(after, changed), ...rootsOf(before, gone)])].sort();
}

/** The steps a dependency change can affect, each with the reason. */
export function selectSteps(
  change: DependencyChange,
  steps: readonly { label: string; packages?: string[] | undefined }[]
): Selection {
  const { before, after, recorded, extra } = change;
  const changed = new Set(change.changed);
  const closures = (name: string) => {
    const key = `node_modules/${name}`;
    return [closure(before, key), closure(after, key)] as const;
  };

  const known = new Set<string>();
  const affected = new Map<string, boolean>();
  const visit = (name: string): void => {
    if (name === ANY_PACKAGE || affected.has(name)) return;
    const [was, is] = closures(name);
    affected.set(
      name,
      was.size !== is.size || [...was, ...is].some((key) => changed.has(key) || !is.has(key))
    );
  };
  const declared = steps.flatMap((step) => step.packages ?? []);
  for (const name of [...declared, ...Object.values(recorded).flat()]) {
    if (name === ANY_PACKAGE) continue;
    visit(name);
    for (const key of closures(name).flatMap((keys) => [...keys])) known.add(key);
  }

  const strangers = change.changed.filter((key) => !known.has(key));
  const why =
    change.moved.length > 0
      ? `direct dependencies were added, removed or moved (${change.moved.join(', ')})`
      : strangers.length > 0
        ? `no recorded step uses ${strangers.map((key) => key.replace(/^node_modules\//, '')).join(', ')}`
        : null;

  const reason = (step: { label: string; packages?: string[] | undefined }): SelectedBy | null => {
    const base = step.packages ?? recorded[step.label];
    if (base === undefined) return { kind: 'unrecorded' };
    const names = step.packages ?? [...new Set([...base, ...(extra[step.label] ?? [])])].sort();
    if (names.length === 0) return null;
    if (names.includes(ANY_PACKAGE)) return { kind: 'unwatched' };
    if (why !== null) return { kind: 'unknown-change', why };
    names.forEach(visit);
    const hit = names.filter((name) => affected.get(name));
    return hit.length > 0 ? { kind: 'uses', names: hit } : null;
  };

  const chosen: Record<string, SelectedBy> = {};
  for (const step of steps) {
    const by = reason(step);
    if (by !== null) chosen[step.label] = by;
  }
  return { changed: changedNames(change), steps: chosen };
}
