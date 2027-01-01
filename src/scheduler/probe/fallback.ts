import type { MachineSample, Probe, TreeRoot } from '../contract/index.js';
import { busyState } from './busy.js';
import { coresState } from './cores.js';
import { attempt, shareInFlight, treesKey, type ProbeDeps } from './deps.js';
import { parsePs } from './parse.js';
import { treeSamples } from './tree.js';

/** For platforms without the darwin tools: node:os for the machine, ps for trees. */
export function fallbackProbe(deps: ProbeDeps): Probe {
  const busy = busyState(deps.os);
  const cores = coresState();
  const machine = shareInFlight(
    async (): Promise<MachineSample> => ({
      at: deps.now(),
      loadAvg1: deps.os.loadavg()[0]!,
      pressureLevel: 1,
      swapUsedBytes: null,
      swapOutPages: null,
      swapInPages: null,
      compressorBytes: null,
      freeBytes: deps.os.freemem(),
      kernelCpuMs: null,
      kernelCores: null,
      busyCores: busy.read()
    }),
    () => ''
  );
  const trees = shareInFlight(async (roots: readonly TreeRoot[], _opts: { footprint: boolean }) => {
    const psOut =
      roots.length > 0
        ? await attempt(() => deps.run('ps', ['-eo', 'pid=,ppid=,pgid=,rss=,time=']))
        : null;
    const at = deps.now();
    return treeSamples(roots, at, psOut === null ? null : parsePs(psOut), null, cores);
  }, treesKey);
  return { machine, trees };
}
