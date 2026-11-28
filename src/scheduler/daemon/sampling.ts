import { HOLDER_CHECK_MS, type MachineSample, type TreeSample } from '../contract/index.js';
import { endGrant } from './grants.js';
import type { CoreCtx } from './state.js';

/** Every fifth tick asks the probe for footprint, which costs more than the rest of a sample. */
const FOOTPRINT_EVERY = 5;

function needed(ctx: CoreCtx): boolean {
  const { state } = ctx;
  return state.grants.size > 0 || state.requests.some((r) => r.want !== null);
}

function applyTree(ctx: CoreCtx, sample: TreeSample): void {
  // A grant that ended while the probe was answering takes no sample.
  const grant = ctx.state.grants.get(sample.grantId);
  if (grant === undefined) return;
  grant.tree = sample;
  if (sample.footprintBytes !== null) {
    grant.footprintBytes = sample.footprintBytes;
    grant.peakFootprintBytes = Math.max(grant.peakFootprintBytes ?? 0, sample.footprintBytes);
  }
  grant.peakRssBytes = Math.max(grant.peakRssBytes ?? 0, sample.rssBytes);
  if (sample.cpuMs !== null) grant.cpuMs = sample.cpuMs;
}

function endExited(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  const now = deps.now();
  for (const grant of [...state.grants.values()]) {
    if (grant.holderPid === null || deps.pidAlive(grant.holderPid)) continue;
    endGrant(ctx, grant, { state: 'exited', exitCode: null, durationMs: now - grant.grantedAt });
  }
}

async function tick(ctx: CoreCtx): Promise<void> {
  const { state, deps } = ctx;
  state.ticks += 1;
  const footprint = state.ticks % FOOTPRINT_EVERY === 0;
  try {
    const roots = [...state.grants.values()].flatMap((g) => (g.root === null ? [] : [g.root]));
    const [machine, trees]: [MachineSample, TreeSample[]] = await Promise.all([
      deps.probe.machine(),
      deps.probe.trees(roots, { footprint })
    ]);
    if (!state.stopped) {
      for (const sample of trees) applyTree(ctx, sample);
      state.previousSample = state.sample;
      state.sample = machine;
      deps.log.append({ v: 1, at: deps.now(), type: 'sample', sample: machine, trees });
    }
  } catch (err) {
    ctx.report('sampling failed', err);
  }
  try {
    if (!state.stopped) endExited(ctx);
  } catch (err) {
    ctx.report('holder check failed', err);
  }
  try {
    ctx.afterChange();
  } catch (err) {
    ctx.report('admission failed', err);
  }
}

/** Runs one tick. A tick already in flight is returned, and nothing is started. */
export function runTick(ctx: CoreCtx): Promise<void> {
  const { state } = ctx;
  if (state.ticking !== null) return state.ticking;
  if (state.stopped) return Promise.resolve();
  const running = tick(ctx).finally(() => {
    state.ticking = null;
  });
  state.ticking = running;
  return running;
}

/** Sets the tick timer when there is work and none is set. Ticks are two seconds apart. */
export function armTick(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  if (state.stopped || state.tickTimer !== null || !needed(ctx)) return;
  state.tickTimer = deps.setTimer(() => {
    state.tickTimer = null;
    if (!needed(ctx)) return;
    void runTick(ctx);
    armTick(ctx);
  }, HOLDER_CHECK_MS);
}
