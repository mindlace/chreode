import type { MachineSample } from '../contract/index.js';
import type { BusyState } from './busy.js';
import { attempt, type ProbeDeps } from './deps.js';
import type { KernelState } from './kernel.js';
import { parseSysctl, parseVmStat } from './parse.js';

/** Not yet shared in flight; the caller wraps it. Never rejects. */
export function darwinMachine(
  deps: ProbeDeps,
  kernel: KernelState,
  busy: BusyState
): () => Promise<MachineSample> {
  return async () => {
    const sysctlRun = attempt(() =>
      deps.run('sysctl', [
        '-n',
        'kern.memorystatus_vm_pressure_level',
        'vm.swapusage',
        'vm.loadavg'
      ])
    );
    const vmStatRun = attempt(() => deps.run('vm_stat', []));
    const [sysctlOut, vmStatOut] = [await sysctlRun, await vmStatRun];
    const at = deps.now();
    const sysctl = sysctlOut === null ? null : parseSysctl(sysctlOut);
    const vm = vmStatOut === null ? null : parseVmStat(vmStatOut);
    return {
      at,
      loadAvg1: sysctl?.loadAvg1 ?? deps.os.loadavg()[0]!,
      pressureLevel: sysctl?.pressureLevel ?? 1,
      swapUsedBytes: sysctl?.swapUsedBytes ?? null,
      swapOutPages: vm?.swapOutPages ?? null,
      swapInPages: vm?.swapInPages ?? null,
      compressorBytes: vm?.compressorBytes ?? null,
      freeBytes: vm?.freeBytes ?? deps.os.freemem(),
      ...kernel.read(),
      busyCores: busy.read()
    };
  };
}
