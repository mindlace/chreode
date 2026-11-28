import { describe, expect, it, vi } from 'vitest';
import type { LogRecord } from '../contract/index.js';
import { memoryFs } from './memory-fs.js';
import { openLog } from './writer.js';

const DIR = '/sched/log';
const T = Date.UTC(2026, 10, 28, 23, 59, 59, 0); // 2026-11-28T23:59:59Z
const stop = (at: number): LogRecord => ({ v: 1, at, type: 'scheduler-stop', reason: 'idle' });

function setup() {
  const mem = memoryFs();
  const error = vi.fn();
  return { mem, error, deps: { fs: mem.fs, now: () => 0, error } };
}

describe('openLog', () => {
  it("writes one JSON line to the file of the record's UTC day", () => {
    const { mem, deps } = setup();
    openLog(DIR, deps).append(stop(T));
    expect(mem.files.get('/sched/log/2026-11-28.jsonl')).toBe(JSON.stringify(stop(T)) + '\n');
  });

  it("rolls over by the record's at, not the clock", () => {
    const { mem, deps } = setup();
    const w = openLog(DIR, deps);
    w.append(stop(T));
    w.append(stop(T + 1000));
    expect(mem.files.get('/sched/log/2026-11-28.jsonl')).toBe(JSON.stringify(stop(T)) + '\n');
    expect(mem.files.get('/sched/log/2026-11-29.jsonl')).toBe(
      JSON.stringify(stop(T + 1000)) + '\n'
    );
  });

  it('creates the directory on first use', () => {
    const { mem, deps } = setup();
    const w = openLog(DIR, deps);
    expect(mem.dirs.size).toBe(0);
    w.append(stop(T));
    expect(mem.dirs.has(DIR)).toBe(true);
  });

  it('does not throw on a write error and reports it once', () => {
    const { mem, error, deps } = setup();
    mem.failWrites = new Error('disk full');
    const w = openLog(DIR, deps);
    expect(() => {
      w.append(stop(T));
      w.append(stop(T));
      w.append(stop(T));
    }).not.toThrow();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      '[chreode] scheduler log: cannot write /sched/log/2026-11-28.jsonl: disk full'
    );
  });

  it('does not throw on a non-finite at and reports once, naming the directory', () => {
    const { error, deps } = setup();
    const w = openLog(DIR, deps);
    expect(() => {
      w.append(stop(NaN));
      w.append(stop(NaN));
    }).not.toThrow();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toContain(DIR);
  });

  it('does not throw when error throws', () => {
    const { mem, deps } = setup();
    mem.failWrites = new Error('disk full');
    const w = openLog(DIR, {
      ...deps,
      error: () => {
        throw new Error('stderr closed');
      }
    });
    expect(() => w.append(stop(T))).not.toThrow();
  });

  it('writes again once the error clears', () => {
    const { mem, deps } = setup();
    const w = openLog(DIR, deps);
    mem.failWrites = new Error('disk full');
    w.append(stop(T));
    mem.failWrites = null;
    w.append(stop(T));
    expect(mem.files.get('/sched/log/2026-11-28.jsonl')).toBe(JSON.stringify(stop(T)) + '\n');
  });

  it('close resolves', async () => {
    const { deps } = setup();
    await expect(openLog(DIR, deps).close()).resolves.toBeUndefined();
  });
});
