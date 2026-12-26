import { describe, expect, it } from 'vitest';
import { treeRows, treeSamples } from './tree.js';
import { coresState } from './cores.js';
import type { PsRow, TopRow } from './parse.js';
import type { TreeRoot } from '../contract/index.js';

const row = (pid: number, ppid: number, pgid: number, rssKb: number, cpuMs: number): PsRow => ({
  pid,
  ppid,
  pgid,
  rssKb,
  cpuMs
});
const ROWS = [
  row(1, 0, 1, 64_000, 64_000),
  row(100, 1, 100, 1_000, 1_000), // the root
  row(101, 100, 100, 2_000, 2_000), // child, same group
  row(102, 101, 102, 4_000, 4_000), // grandchild in its own group
  row(103, 1, 100, 8_000, 8_000), // parent exited, still in the group
  row(200, 1, 200, 16_000, 16_000), // unrelated
  row(201, 999, 201, 32_000, 32_000), // parent not in the table
  row(300, 301, 300, 1, 1), // 300 and 301 are each other's parent
  row(301, 300, 300, 1, 1)
];
const pids = (root: TreeRoot) =>
  treeRows(ROWS, root)
    .map((r) => r.pid)
    .sort((a, b) => a - b);

const TOP_ROWS: TopRow[] = [
  { pid: 100, memBytes: 10, cpuMs: 1 },
  { pid: 101, memBytes: 20, cpuMs: 1 },
  { pid: 200, memBytes: 40, cpuMs: 1 }
];
const both = { grantId: 'a', rootPid: 100, pgid: 100 };
const gone = { grantId: 'b', rootPid: 555, pgid: 556 };
const child = { grantId: 'c', rootPid: 101, pgid: null };

describe('treeRows', () => {
  it('collects the root and its descendants by descent', () => {
    expect(pids({ grantId: 'g', rootPid: 100, pgid: null })).toEqual([100, 101, 102]);
  });

  it('collects the members of the group when the root has exited', () => {
    expect(pids({ grantId: 'g', rootPid: 555, pgid: 100 })).toEqual([100, 101, 103]);
  });

  it('returns each row once when descent and group overlap', () => {
    expect(pids({ grantId: 'g', rootPid: 100, pgid: 100 })).toEqual([100, 101, 102, 103]);
  });

  it('returns nothing when the root has exited and the group is empty', () => {
    expect(pids({ grantId: 'g', rootPid: 555, pgid: 556 })).toEqual([]);
  });

  it('ends a walk at a missing parent or a parent cycle', () => {
    expect(pids({ grantId: 'g', rootPid: 200, pgid: null })).toEqual([200]);
  });
});

describe('treeSamples', () => {
  it('sums each tree, counting a row in every tree that holds it', () => {
    expect(treeSamples([both, gone, child], 7, ROWS, null, coresState())).toEqual([
      {
        grantId: 'a',
        at: 7,
        processes: 4,
        rssBytes: 15_360_000,
        footprintBytes: null,
        cpuMs: 15_000,
        cores: null
      },
      {
        grantId: 'b',
        at: 7,
        processes: 0,
        rssBytes: 0,
        footprintBytes: null,
        cpuMs: 0,
        cores: null
      },
      {
        grantId: 'c',
        at: 7,
        processes: 2,
        rssBytes: 6_144_000,
        footprintBytes: null,
        cpuMs: 6_000,
        cores: null
      }
    ]);
  });

  it('sums footprint from top, counting a pid absent from top as 0', () => {
    expect(
      treeSamples([both, gone], 7, ROWS, TOP_ROWS, coresState()).map((s) => s.footprintBytes)
    ).toEqual([30, 0]);
  });

  it('reports an unread ps as empty trees with null cpu', () => {
    expect(treeSamples([both, gone], 7, null, TOP_ROWS, coresState())).toEqual([
      {
        grantId: 'a',
        at: 7,
        processes: 0,
        rssBytes: 0,
        footprintBytes: null,
        cpuMs: null,
        cores: null
      },
      {
        grantId: 'b',
        at: 7,
        processes: 0,
        rssBytes: 0,
        footprintBytes: null,
        cpuMs: null,
        cores: null
      }
    ]);
  });

  it('returns no samples for no roots', () => {
    expect(treeSamples([], 7, ROWS, TOP_ROWS, coresState())).toEqual([]);
  });

  it('counts an unreadable MEM cell as 0 while summing the rest', () => {
    const unreadable: TopRow[] = [
      { pid: 100, memBytes: 10, cpuMs: 1 },
      { pid: 101, memBytes: null, cpuMs: 1 }
    ];
    expect(treeSamples([both], 7, ROWS, unreadable, coresState())[0]!.footprintBytes).toBe(10);
  });

  it('reports null footprint for a tree with processes and no readable cell', () => {
    const unreadable: TopRow[] = [
      { pid: 100, memBytes: 10, cpuMs: 1 },
      { pid: 101, memBytes: null, cpuMs: 1 }
    ];
    expect(treeSamples([child], 7, ROWS, unreadable, coresState())[0]!.footprintBytes).toBeNull();
    const absent = { grantId: 'd', rootPid: 201, pgid: null };
    expect(treeSamples([absent], 7, ROWS, TOP_ROWS, coresState())[0]!.footprintBytes).toBeNull();
    expect(treeSamples([both], 7, ROWS, [], coresState())[0]!.footprintBytes).toBeNull();
  });

  it('treats a readable 0B as a measurement', () => {
    const zero: TopRow[] = [{ pid: 101, memBytes: 0, cpuMs: 1 }];
    expect(treeSamples([child], 7, ROWS, zero, coresState())[0]!.footprintBytes).toBe(0);
  });

  it("gives each tree's cores, and forgets a tree not asked for", () => {
    const cores = coresState();
    const later = ROWS.map((r) => (r.pid === 101 ? { ...r, cpuMs: r.cpuMs + 3000 } : r));
    treeSamples([both, child], 0, ROWS, null, cores);
    expect(treeSamples([both], 2000, later, null, cores).map((s) => s.cores)).toEqual([1.5]);
    expect(treeSamples([both, child], 4000, later, null, cores).map((s) => s.cores)).toEqual([
      0,
      null
    ]);
  });
});
