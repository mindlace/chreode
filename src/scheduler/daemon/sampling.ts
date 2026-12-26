import { HOLDER_CHECK_MS, type MachineSample, type TreeSample } from '../contract/index.js';
import { coreRate, OUTSIDE_SAMPLES, OUTSIDE_WINDOW_MS } from './cpu.js';
import { endGrant } from './grants.js';
import type { CoreCtx } from './state.js';

/** Every fifth tick asks the probe for footprint, which costs more than the rest of a sample. */
const FOOTPRINT_EVERY = 5;

/** The first tick comes sooner, so that a want does not wait long for the machine's CPU use. */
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
  if (sample.cpuMs !== null) {
    grant.cpuMs = sample.cpuMs;
    const rate = coreRate(grant.lastCpu, sample);
    grant.lastCpu = { at: sample.at, cpuMs: sample.cpuMs };
    if (rate !== null) {
      grant.coreRates.push(rate);
      grant.liveCores = rate;
    }
  }
}

/**
 * Stores the cores used outside our units. The machine's figure covers the time since the
 * sample before, so a unit that ended in that time would count as outside work: no reading then.
 */
function readOutside(ctx: CoreCtx, machine: MachineSample): void {
  const { state, deps } = ctx;
  if (state.grantsEnded !== state.grantsEndedAtSample) return;
  let live = 0;
  for (const grant of state.grants.values()) {
    if (grant.liveCores === null) return;
    live += grant.liveCores;
  }
  const busy = machine.busyCores ?? null;
  const cores = busy === null ? 0 : Math.max(0, busy - live);
  state.outside = [...state.outside, { at: deps.now(), cores }].slice(-OUTSIDE_SAMPLES);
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
  const grantsEnded = state.grantsEnded;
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
      readOutside(ctx, machine);
      // A unit that ended while the probe was answering also spoils the next reading.
      state.grantsEndedAtSample = grantsEnded;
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

/** True when there is no recent machine sample, and no tick in flight to bring one. */
function needsSample({ state, deps }: CoreCtx): boolean {
  if (state.ticking !== null) return false;
  return state.sample === null || deps.now() - state.sample.at > OUTSIDE_WINDOW_MS;
}

/**
 * Sets the tick timer when there is work and none is set. Ticks are two seconds apart; the first
 * one after a quiet time comes sooner.
 */
export function armTick(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  if (state.stopped || state.tickTimer !== null || !needed(ctx)) return;
  const wait = needsSample(ctx) ? FIRST_TICK_MS : HOLDER_CHECK_MS;
  state.tickTimer = deps.setTimer(() => {
    state.tickTimer = null;
    if (!needed(ctx)) return;
    void runTick(ctx);
    armTick(ctx);
  }, wait);
}
