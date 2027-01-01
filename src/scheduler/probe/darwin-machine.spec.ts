import { describe, expect, it } from 'vitest';
import { busyState } from './busy.js';
import { darwinMachine } from './darwin-machine.js';
import { kernelState } from './kernel.js';
import type { ProbeDeps } from './deps.js';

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

const FULL = {
  at: 1_000,
  loadAvg1: 6.28,
  pressureLevel: 1,
  swapUsedBytes: Math.round(5273.88 * 1024 ** 2),
  swapOutPages: 23_649_124,
  swapInPages: 17_851_062,
  compressorBytes: 5_063_426_048,
  freeBytes: 307_757_056,
  kernelCpuMs: null,
  kernelCores: null,
  busyCores: null
};
const NEITHER = {
  ...FULL,
  loadAvg1: 9.5,
  swapUsedBytes: null,
  swapOutPages: null,
  swapInPages: null,
  compressorBytes: null,
  freeBytes: 123_456
};
const OS = {
  loadavg: () => [9.5, 0, 0],
  freemem: () => 123_456,
  cpus: () => [],
  availableParallelism: () => 1
};

type Answer = string | Error;
function setup(answers: { sysctl: Answer; vm_stat: Answer }) {
  const calls: Array<[string, readonly string[]]> = [];
  const run: ProbeDeps['run'] = async (file, args) => {
    calls.push([file, args]);
    const answer = answers[file as 'sysctl' | 'vm_stat'];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const kernel = kernelState();
  const machine = darwinMachine({ run, now: () => 1_000, os: OS }, kernel, busyState(OS));
  return { calls, kernel, machine };
}

describe('darwinMachine', () => {
  it('builds the sample from sysctl and vm_stat and runs exactly those commands', async () => {
    const { calls, machine } = setup({ sysctl: SYSCTL, vm_stat: VM_STAT });
    expect(await machine()).toEqual(FULL);
    expect(calls).toEqual([
      ['sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage', 'vm.loadavg']],
      ['vm_stat', []]
    ]);
  });

  it('starts both commands before either resolves', async () => {
    const calls: string[] = [];
    const resolvers: Array<(out: string) => void> = [];
    const run: ProbeDeps['run'] = (file) => {
      calls.push(file);
      return new Promise<string>((resolve) => resolvers.push(resolve));
    };
    const machine = darwinMachine({ run, now: () => 1_000, os: OS }, kernelState(), busyState(OS));
    const pending = machine();
    expect(calls).toEqual(['sysctl', 'vm_stat']);
    resolvers[0]!(SYSCTL);
    resolvers[1]!(VM_STAT);
    expect(await pending).toEqual(FULL);
  });

  it('falls back to the os load average when sysctl rejects', async () => {
    const { machine } = setup({ sysctl: new Error('exit 1'), vm_stat: VM_STAT });
    expect(await machine()).toEqual({
      ...FULL,
      loadAvg1: 9.5,
      pressureLevel: 1,
      swapUsedBytes: null
    });
  });

  it('falls back to os free memory when vm_stat rejects', async () => {
    const { machine } = setup({ sysctl: SYSCTL, vm_stat: new Error('exit 1') });
    expect(await machine()).toEqual({
      ...FULL,
      freeBytes: 123_456,
      compressorBytes: null,
      swapOutPages: null,
      swapInPages: null
    });
  });

  it('resolves when both commands reject', async () => {
    const { machine } = setup({ sysctl: new Error('a'), vm_stat: new Error('b') });
    expect(await machine()).toEqual(NEITHER);
  });

  it('treats unparseable output like a failed command', async () => {
    const { machine } = setup({ sysctl: 'x\ny\nz', vm_stat: 'nothing' });
    expect(await machine()).toEqual(NEITHER);
  });

  it('reports the stored kernel_task readings on every call', async () => {
    const { kernel, machine } = setup({ sysctl: SYSCTL, vm_stat: VM_STAT });
    kernel.store(45_842_000, 500);
    kernel.store(45_845_000, 2_500);
    const expected = { ...FULL, kernelCpuMs: 45_845_000, kernelCores: 1.5 };
    expect(await machine()).toEqual(expected);
    expect(await machine()).toEqual(expected);
  });

  it.each([2, 4])('reports pressure level %i from sysctl', async (level) => {
    const { machine } = setup({ sysctl: SYSCTL.replace(/^1/, String(level)), vm_stat: VM_STAT });
    expect(await machine()).toEqual({ ...FULL, pressureLevel: level });
  });

  it('resolves with the defaults when run throws synchronously', async () => {
    const run: ProbeDeps['run'] = () => {
      throw new Error('sync');
    };
    const machine = darwinMachine({ run, now: () => 1_000, os: OS }, kernelState(), busyState(OS));
    expect(await machine()).toEqual(NEITHER);
  });
});
