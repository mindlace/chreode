import { describe, expect, it, vi } from 'vitest';
import type { LogRecord } from '../contract/index.js';
import { memoryFs } from './memory-fs.js';
import { readLog } from './reader.js';
import { openLog } from './writer.js';

const DIR = '/sched/log';
const D1 = Date.UTC(2026, 10, 27, 12);
const D2 = Date.UTC(2026, 10, 28, 12);
const stop = (at: number): LogRecord => ({ v: 1, at, type: 'scheduler-stop', reason: 'idle' });
const line = (at: number): string => JSON.stringify(stop(at)) + '\n';

function setup(files: Record<string, string>) {
  const mem = memoryFs(files);
  const error = vi.fn();
  const read = vi.fn(mem.fs.readFileSync);
  const deps = {
    fs: { ...mem.fs, readFileSync: read as typeof mem.fs.readFileSync },
    now: () => 0,
    error
  };
  return { mem, error, read, deps };
}

describe('readLog', () => {
  it('yields records in file order across files in name order', () => {
    const { deps } = setup({
      [`${DIR}/2026-11-28.jsonl`]: line(D2) + line(D2 + 1),
      [`${DIR}/2026-11-27.jsonl`]: line(D1)
    });
    expect([...readLog(DIR, {}, deps)].map((r) => r.at)).toEqual([D1, D2, D2 + 1]);
  });

  it('reads only files on or after the day of since', () => {
    const { deps, read } = setup({
      [`${DIR}/2026-11-27.jsonl`]: line(D1),
      [`${DIR}/2026-11-28.jsonl`]: line(D2)
    });
    expect([...readLog(DIR, { since: D2 }, deps)].map((r) => r.at)).toEqual([D2]);
    expect(read.mock.calls.map((c) => c[0])).toEqual([`${DIR}/2026-11-28.jsonl`]);
  });

  it('skips a record older than since inside the first file', () => {
    const { deps } = setup({ [`${DIR}/2026-11-28.jsonl`]: line(D2 - 1) + line(D2) });
    expect([...readLog(DIR, { since: D2 }, deps)].map((r) => r.at)).toEqual([D2]);
  });

  it('skips a line that does not parse and one that is not a record', () => {
    const text =
      ['{"v":1,"at":', 'null', '42', '[]', '', JSON.stringify(stop(D2))].join('\n') + '\n';
    const { deps } = setup({ [`${DIR}/2026-11-28.jsonl`]: text });
    expect([...readLog(DIR, {}, deps)]).toEqual([stop(D2)]);
  });

  it('skips a record whose v is not 1', () => {
    const bad = JSON.stringify({ ...stop(D2 + 1), v: 2 }) + '\n';
    const { deps } = setup({ [`${DIR}/2026-11-28.jsonl`]: line(D2) + bad + line(D2 + 2) });
    expect([...readLog(DIR, {}, deps)].map((r) => r.at)).toEqual([D2, D2 + 2]);
  });

  it('ignores entries that are not day files', () => {
    const { deps } = setup({
      [`${DIR}/.DS_Store`]: line(D2),
      [`${DIR}/notes.txt`]: line(D2),
      [`${DIR}/2026-11-28.jsonl.bak`]: line(D2)
    });
    expect([...readLog(DIR, {}, deps)]).toEqual([]);
  });

  it('yields nothing when the directory does not exist', () => {
    const { deps, error } = setup({});
    expect([...readLog('/absent', {}, deps)]).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it('reads back what the writer wrote', () => {
    const { deps } = setup({});
    const records = [stop(D1), stop(D2), stop(D2 + 5)];
    const w = openLog(DIR, deps);
    for (const r of records) w.append(r);
    expect([...readLog(DIR, {}, deps)]).toEqual(records);
  });
});
