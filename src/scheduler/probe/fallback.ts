import type { MachineSample, Probe, TreeRoot } from '../contract/index.js';
import { shareInFlight, type ProbeDeps } from './deps.js';
import { parsePs } from './parse.js';
import { treeSamples } from './tree.js';

const treesKey = (roots: readonly TreeRoot[], opts: { footprint: boolean }): string =>
  JSON.stringify([roots.map((r) => [r.grantId, r.rootPid, r.pgid]), opts.footprint]);

/** For platforms without the darwin tools: node:os for the machine, ps for trees. */
export function fallbackProbe(deps: ProbeDeps): Probe {
  const machine = shareInFlight(
    async (): Promise<MachineSample> => ({
      at: deps.now(),
      loadAvg1: deps.os.loadavg()[0]!,
      pressureLevel: 1,
      swapUsedBytes: null,
      swapOutPages: null,
      compressorBytes: null,
      freeBytes: deps.os.freemem(),
      kernelCpuMs: null,
      kernelCores: null
    }),
    () => ''
  );
  const trees = shareInFlight(async (roots: readonly TreeRoot[], _opts: { footprint: boolean }) => {
    const psOut =
      roots.length > 0
        ? await deps.run('ps', ['-eo', 'pid=,ppid=,pgid=,rss=,time=']).then(
            (out) => out,
            () => null
          )
        : null;
    const at = deps.now();
    return treeSamples(roots, at, psOut === null ? null : parsePs(psOut), null);
  }, treesKey);
  return { machine, trees };
}
