import { execFile } from 'node:child_process';
import * as os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { ProbeDeps } from './deps.js';
import { createProbe } from './index.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:os', () => ({
  loadavg: vi.fn(() => [0, 0, 0]),
  freemem: vi.fn(() => 0),
  cpus: vi.fn(() => []),
  availableParallelism: vi.fn(() => 1)
}));

const SYSCTL = `1
total = 6144.00M  used = 5273.88M  free = 870.12M  (encrypted)
{ 6.28 3.24 3.13 }
`;

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    18784.
Pages active:                                 485886.
Pages inactive:                               483470.
Pages speculative:                              1083.
Pages throttled:                                   0.
Pages wired down:                             215881.
Pages purgeable:                                 186.
"Translation faults":                    24849867112.
Pages copy-on-write:                       729281767.
Pages zero filled:                       15309386964.
Pages reactivated:                        2038805709.
Pages purged:                               47128253.
File-backed pages:                            224497.
Anonymous pages:                              745942.
Pages stored in compressor:                   624049.
Pages occupied by compressor:                 309047.
Decompressions:                           1819469331.
Compressions:                             2180884866.
Pageins:                                   259470505.
Pageouts:                                      16709.
Swapins:                                    17851062.
Swapouts:                                   23649124.
`;

const PS = `    1     0     1   7824  88:05.00
  229 95979   229  42512   0:32.10
  612     1   612  61072 530:01.17
58939 58260 58939   9504   0:01.76
58958 58939 58939  32256   4:29.64
58959 58958 58939   8144   1:07.53
`;

const root = { grantId: 'g1', rootPid: 58939, pgid: 58939 };

function fakes() {
  const calls: Array<[string, readonly string[]]> = [];
  const answers: Record<string, string> = { ps: PS, sysctl: SYSCTL, vm_stat: VM_STAT };
  const deps: ProbeDeps = {
    run: async (file, args) => {
      calls.push([file, args]);
      return answers[file] ?? '';
    },
    now: () => 1_000,
    os: {
      loadavg: () => [9.5, 0, 0],
      freemem: () => 123_456,
      cpus: () => [],
      availableParallelism: () => 1
    }
  };
  return { calls, deps };
}

describe('createProbe', () => {
  it('uses the darwin probe on darwin', async () => {
    const { calls, deps } = fakes();
    await createProbe('darwin', deps).trees([root], { footprint: false });
    expect(calls[0]?.[0]).toBe('ps');
    expect(calls[0]?.[1][0]).toBe('-axo');
  });

  it('uses the fallback probe on linux', async () => {
    const { calls, deps } = fakes();
    await createProbe('linux', deps).trees([root], { footprint: false });
    expect(calls[0]?.[0]).toBe('ps');
    expect(calls[0]?.[1][0]).toBe('-eo');
  });

  it('samples the machine from node:os on win32', async () => {
    const { calls, deps } = fakes();
    expect((await createProbe('win32', deps).machine()).loadAvg1).toBe(9.5);
    expect(calls).toEqual([]);
  });

  it('runs sysctl and vm_stat for the darwin machine', async () => {
    const { calls, deps } = fakes();
    await createProbe('darwin', deps).machine();
    expect(calls.map(([file]) => file)).toContain('sysctl');
    expect(calls.map(([file]) => file)).toContain('vm_stat');
  });

  it('defaults the platform to process.platform', async () => {
    const { calls, deps } = fakes();
    await createProbe(undefined, deps).trees([root], { footprint: false });
    expect(calls[0]?.[1][0]).toBe(process.platform === 'darwin' ? '-axo' : '-eo');
  });

  it('constructs with no deps, calling nothing but the first CPU reading', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      expect(typeof createProbe()).toBe('object');
      expect(execFile).not.toHaveBeenCalled();
      expect(os.loadavg).not.toHaveBeenCalled();
      expect(os.freemem).not.toHaveBeenCalled();
      expect(os.cpus).toHaveBeenCalledTimes(1);
      expect(now).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});
