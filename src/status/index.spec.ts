import { describe, expect, it, vi } from 'vitest';
import type { SchedulerStatus } from '../scheduler/contract/index.js';
import { formatStatus } from './format.js';
import { statusCommand } from './index.js';

const status: SchedulerStatus = {
  schedulerPid: 1234,
  chreodeVersion: '0.0.0',
  policy: 'default',
  braked: [],
  sample: null,
  running: [],
  waiting: []
};

describe('statusCommand', () => {
  it('reports no scheduler and returns 0', async () => {
    const out: string[] = [];
    const code = await statusCommand({}, null, {
      queryStatus: async () => null,
      write: (t) => out.push(t)
    });
    expect(code).toBe(0);
    expect(out).toEqual(['[chreode] no scheduler is running\n']);
  });

  it('writes the status as one line of JSON with --json', async () => {
    const out: string[] = [];
    const code = await statusCommand({ json: true }, null, {
      queryStatus: async () => status,
      write: (t) => out.push(t)
    });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(JSON.stringify(status) + '\n');
    expect(out[0].trimEnd()).not.toContain('\n');
    expect(JSON.parse(out[0])).toEqual(status);
  });

  it('writes the text form from a hand-built status', async () => {
    const out: string[] = [];
    const code = await statusCommand({}, null, {
      queryStatus: async () => status,
      now: () => 1_000_000,
      write: (t) => out.push(t)
    });
    expect(code).toBe(0);
    expect(out).toEqual([formatStatus(status, 1_000_000) + '\n']);
  });

  it('calls queryStatus with no arguments', async () => {
    const q = vi.fn(async () => null);
    await statusCommand({}, null, { queryStatus: q, write: () => {} });
    expect(q).toHaveBeenCalledTimes(1);
    expect(q.mock.calls[0]).toEqual([]);
  });

  it('rejects with the queryStatus error and writes nothing', async () => {
    const out: string[] = [];
    const err = new Error('boom');
    await expect(
      statusCommand({}, null, { queryStatus: () => Promise.reject(err), write: (t) => out.push(t) })
    ).rejects.toBe(err);
    expect(out).toEqual([]);
  });
});
