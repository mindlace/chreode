import type { CoresState } from './cores.js';
import type { PsRow, TopRow } from './parse.js';
import type { TreeRoot, TreeSample } from '../contract/index.js';

/** The rows of one root's tree: the root itself, every descendant of rootPid, every member of group pgid. Each row once. */
export function treeRows(rows: readonly PsRow[], root: TreeRoot): PsRow[] {
  return collect(indexByPid(rows), rows, root);
}

function indexByPid(rows: readonly PsRow[]): Map<number, PsRow> {
  return new Map(rows.map((r) => [r.pid, r]));
}

function collect(
  byPid: ReadonlyMap<number, PsRow>,
  rows: readonly PsRow[],
  root: TreeRoot
): PsRow[] {
  const descends = (start: PsRow): boolean => {
    const visited = new Set<number>();
    let current: PsRow | undefined = start;
    while (current && !visited.has(current.pid)) {
      if (current.pid === root.rootPid) return true;
      visited.add(current.pid);
      if (current.ppid === 0) return false;
      current = byPid.get(current.ppid);
    }
    return false;
  };
  return rows.filter((r) => (root.pgid !== null && r.pgid === root.pgid) || descends(r));
}

/** One TreeSample per root, in the order of `roots`.
 *  ps null: processes 0, rssBytes 0, footprintBytes null, cpuMs null, cores null.
 *  top null: footprintBytes null.
 *  A tree pid with no top row, or with a null memBytes, counts as 0 bytes.
 *  A tree that has processes, none with a non-null memBytes in top: footprintBytes null.
 *  `cores` takes each tree's rows, and forgets a grant that has no root here. */
export function treeSamples(
  roots: readonly TreeRoot[],
  at: number,
  ps: readonly PsRow[] | null,
  top: readonly TopRow[] | null,
  cores: CoresState
): TreeSample[] {
  cores.keep(roots.map((r) => r.grantId));
  const byPid = ps ? indexByPid(ps) : null;
  const memByPid = top ? new Map(top.map((t) => [t.pid, t.memBytes])) : null;
  return roots.map((root) => {
    if (!ps || !byPid) {
      return {
        grantId: root.grantId,
        at,
        processes: 0,
        rssBytes: 0,
        footprintBytes: null,
        cpuMs: null,
        cores: cores.read(root.grantId, at, null)
      };
    }
    const members = collect(byPid, ps, root);
    let footprintBytes: number | null = null;
    if (memByPid) {
      let sum = 0;
      let measured = false;
      for (const m of members) {
        const mem = memByPid.get(m.pid) ?? null;
        if (mem !== null) {
          sum += mem;
          measured = true;
        }
      }
      footprintBytes = measured || members.length === 0 ? sum : null;
    }
    return {
      grantId: root.grantId,
      at,
      processes: members.length,
      rssBytes: members.reduce((n, m) => n + m.rssKb, 0) * 1024,
      footprintBytes,
      cpuMs: members.reduce((n, m) => n + m.cpuMs, 0),
      cores: cores.read(root.grantId, at, members)
    };
  });
}
