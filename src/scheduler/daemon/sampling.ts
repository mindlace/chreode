import { HOLDER_CHECK_MS, type MachineSample, type TreeSample } from '../contract/index.js';
import { SAMPLE_GAP_MS, thrashSignals } from '../policy/brakes.js';
import { resolveParams } from '../policy/params.js';
import { endGrant } from './grants.js';
import { stopNewest } from './requeue.js';
import type { CoreCtx } from './state.js';

/** Every fifth tick with a grant held asks the probe for footprint, which can take seconds. */
const FOOTPRINT_EVERY = 5;

/** The first tick after a quiet time comes sooner than the two seconds between later ones. */
export const FIRST_TICK_MS = 500;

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
  const cores = sample.cores ?? null;
  if (cores !== null) {
    grant.coreRates.push(cores);
    grant.liveCores = cores;
  }
}

function applyMachine(ctx: CoreCtx, sample: MachineSample): void {
  const { state, deps } = ctx;
  const previous = state.sample;
  state.previousSample = previous;
  state.sample = sample;
  const unbroken = previous !== null && sample.at - previous.at <= SAMPLE_GAP_MS;
  if (!unbroken) {
    state.thrashingSince = null;
    state.criticalSince = null;
  }
  const thrashing = thrashSignals(sample, previous, resolveParams(deps.params)).length > 0;
  if (!thrashing || state.grants.size === 0) state.thrashingSince = null;
  else state.thrashingSince ??= sample.at;
  if (sample.pressureLevel !== 4 || state.grants.size === 0) state.criticalSince = null;
  else state.criticalSince ??= sample.at;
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
  const held = state.grants.size > 0;
  if (held) state.ticks += 1;
  const footprint = held && state.ticks % FOOTPRINT_EVERY === 0;
  try {
    const roots = [...state.grants.values()].flatMap((g) => (g.root === null ? [] : [g.root]));
    const [sample, trees] = await Promise.all([
      deps.probe.machine(),
      deps.probe.trees(roots, { footprint })
    ]);
    if (!state.stopped) {
      for (const t of trees) applyTree(ctx, t);
      applyMachine(ctx, sample);
      deps.log.append({ v: 1, at: deps.now(), type: 'sample', sample, trees });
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
    if (!state.stopped) stopNewest(ctx);
  } catch (err) {
    ctx.report('requeue failed', err);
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

/**
 * Sets the tick timer when there is work and none is set. Ticks are two seconds apart; with no
 * tick in flight this is the first after a quiet time, and it comes sooner.
 */
export function armTick(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  if (state.stopped || state.tickTimer !== null || !needed(ctx)) return;
  state.tickTimer = deps.setTimer(
    () => {
      state.tickTimer = null;
      if (!needed(ctx)) return;
      void runTick(ctx);
      armTick(ctx);
    },
    state.ticking === null ? FIRST_TICK_MS : HOLDER_CHECK_MS
  );
}
