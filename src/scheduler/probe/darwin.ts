import type { Probe, TreeRoot } from '../contract/index.js';
import { busyState } from './busy.js';
import { coresState } from './cores.js';
import { darwinMachine } from './darwin-machine.js';
import { attempt, shareInFlight, treesKey, type ProbeDeps } from './deps.js';
import { kernelState } from './kernel.js';
import { parsePs, parseTop } from './parse.js';
import { treeSamples } from './tree.js';

/** One kernelState, one busyState and one coresState per probe. machine and trees are each shared in flight. */
export function darwinProbe(deps: ProbeDeps): Probe {
  const kernel = kernelState();
  const busy = busyState(deps.os.cpus);
  const cores = coresState();
  const machine = shareInFlight(darwinMachine(deps, kernel, busy), () => '');
  const trees = shareInFlight(async (roots: readonly TreeRoot[], opts: { footprint: boolean }) => {
    const psRun =
      roots.length > 0
        ? attempt(() => deps.run('ps', ['-axo', 'pid=,ppid=,pgid=,rss=,time=']))
        : Promise.resolve(null);
    const topRun = opts.footprint
      ? attempt(() => deps.run('top', ['-l', '1', '-stats', 'pid,mem,time']))
      : Promise.resolve(null);
    // Each answer is timed as it comes: top can take seconds longer than ps, and a rate worked out
    // over the wrong time is wrong.
    const timed = async (out: Promise<string | null>) => ({ out: await out, at: deps.now() });
    const [psDone, topDone] = await Promise.all([timed(psRun), timed(topRun)]);
    const ps = psDone.out === null ? null : parsePs(psDone.out);
    const top = topDone.out === null ? null : parseTop(topDone.out);
    const kernelCpuMs = top?.find((row) => row.pid === 0)?.cpuMs ?? null;
    if (kernelCpuMs !== null) kernel.store(kernelCpuMs, topDone.at);
    return treeSamples(roots, psDone.at, ps, opts.footprint ? top : null, cores);
  }, treesKey);
  return { machine, trees };
}
