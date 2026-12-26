import type { PsRow } from './parse.js';

export interface CoresState {
  /**
   * The cores the tree's processes used since the grant's sample before, which this one replaces.
   * A process not seen then, or whose CPU time fell (its pid was used again), counts whole; one
   * that has ended counts nothing. Null for a grant's first sample, so CPU used before it never
   * counts. Null with no rows (ps failed) or no time passed, and then the sample before is kept.
   */
  read(grantId: string, at: number, rows: readonly PsRow[] | null): number | null;
  /** Forgets every grant not named. */
  keep(grantIds: readonly string[]): void;
}

interface Baseline {
  at: number;
  cpuMs: ReadonlyMap<number, number>; // by pid
}

export function coresState(): CoresState {
  const baselines = new Map<string, Baseline>();
  return {
    read(grantId, at, rows) {
      const last = baselines.get(grantId);
      if (rows === null || at === last?.at) return null;
      baselines.set(grantId, { at, cpuMs: new Map(rows.map((r) => [r.pid, r.cpuMs])) });
      // A clock that went back gives no rate; this sample is the new baseline.
      if (last === undefined || at < last.at) return null;
      let used = 0;
      for (const { pid, cpuMs } of rows) {
        const before = last.cpuMs.get(pid) ?? 0;
        used += cpuMs < before ? cpuMs : cpuMs - before;
      }
      return used / (at - last.at);
    },
    keep(grantIds) {
      const kept = new Set(grantIds);
      for (const id of baselines.keys()) if (!kept.has(id)) baselines.delete(id);
    }
  };
}
