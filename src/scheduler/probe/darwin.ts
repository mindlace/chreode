import type { Probe, TreeRoot } from '../contract/index.js';
import { darwinMachine } from './darwin-machine.js';
import { shareInFlight, type ProbeDeps } from './deps.js';
import { kernelState } from './kernel.js';
import { parsePs, parseTop } from './parse.js';
import { treeSamples } from './tree.js';

const attempt = (run: Promise<string>): Promise<string | null> =>
  run.then(
    (out) => out,
    () => null
  );

const treesKey = (roots: readonly TreeRoot[], opts: { footprint: boolean }): string =>
  JSON.stringify([roots.map((r) => [r.grantId, r.rootPid, r.pgid]), opts.footprint]);

/** One kernelState per probe. machine and trees are each shared in flight. */
export function darwinProbe(deps: ProbeDeps): Probe {
  const kernel = kernelState();
  const machine = shareInFlight(darwinMachine(deps, kernel), () => '');
  const trees = shareInFlight(async (roots: readonly TreeRoot[], opts: { footprint: boolean }) => {
    const psRun =
      roots.length > 0
        ? attempt(deps.run('ps', ['-axo', 'pid=,ppid=,pgid=,rss=,time=']))
        : Promise.resolve(null);
    const topRun = opts.footprint
      ? attempt(deps.run('top', ['-l', '1', '-stats', 'pid,mem,time']))
      : Promise.resolve(null);
    const [psOut, topOut] = [await psRun, await topRun];
    const at = deps.now();
    const ps = psOut === null ? null : parsePs(psOut);
    const top = topOut === null ? null : parseTop(topOut);
    const kernelCpuMs = top?.find((row) => row.pid === 0)?.cpuMs ?? null;
    if (kernelCpuMs !== null) kernel.store(kernelCpuMs, at);
    return treeSamples(roots, at, ps, opts.footprint ? top : null);
  }, treesKey);
  return { machine, trees };
}
