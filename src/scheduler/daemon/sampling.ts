import { HOLDER_CHECK_MS, type MachineSample, type TreeSample } from '../contract/index.js';
import { FRESH_MS, OUTSIDE_SAMPLES, OUTSIDE_WINDOW_MS, outsideCores } from './cpu.js';
import { endGrant } from './grants.js';
import type { CoreCtx, MachineBaseline } from './state.js';

/**
 * Every fifth tick with a grant held asks the probe for footprint, which can take seconds; a unit
 * that waits on an empty machine must not wait for that.
 */
const FOOTPRINT_EVERY = 5;

/** The first tick, and those on an empty machine whose CPU use a want waits for, come sooner. */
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

interface MachineReading {
  machine: MachineSample;
  at: number;
  since: MachineBaseline; // the reading before, which this one's CPU use starts from
}

/**
 * Reads the machine; the reading is the baseline of the next. The baseline before is taken when
 * the probe is asked: the probe shares its answer among calls in flight, and then the answer may
 * cover more time than the last baseline says.
 */
async function readMachine({ state, deps }: CoreCtx): Promise<MachineReading> {
  const since = state.baseline;
  const { grantsEnded } = state;
  const machine = await deps.probe.machine();
  const at = deps.now();
  state.baseline = { at, grantsEnded };
  return { machine, at, since };
}

/**
 * Stores the cores used outside our units. The machine's figure covers the time since the
 * reading before, so a unit that ended in that time would count as outside work: no reading then.
 * On an empty machine a figure over a long time hides work that has just begun: none then either.
 */
function readOutside(ctx: CoreCtx, { machine, at, since }: MachineReading): void {
  const { state } = ctx;
  if (state.grantsEnded !== since.grantsEnded) return;
  if (state.grants.size === 0 && at - since.at > FRESH_MS) return;
  let live = 0;
  for (const grant of state.grants.values()) {
    if (grant.liveCores === null) return;
    live += grant.liveCores;
  }
  const busy = machine.busyCores ?? null;
  const cores = busy === null ? 0 : Math.max(0, busy - live);
  state.outside = [...state.outside, { at, cores }].slice(-OUTSIDE_SAMPLES);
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
    const [reading, trees]: [MachineReading, TreeSample[]] = await Promise.all([
      readMachine(ctx),
      deps.probe.trees(roots, { footprint })
    ]);
    if (!state.stopped) {
      for (const sample of trees) applyTree(ctx, sample);
      state.previousSample = state.sample;
      state.sample = reading.machine;
      readOutside(ctx, reading);
      deps.log.append({ v: 1, at: deps.now(), type: 'sample', sample: reading.machine, trees });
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
    // On an empty machine the next tick depends on whether this one brought a reading.
    armTick(ctx);
  });
  state.ticking = running;
  return running;
}

/** The time to the next tick. A tick in flight is taken to bring what is missing. */
function tickWait({ state, deps }: CoreCtx): number {
  if (state.ticking !== null) return HOLDER_CHECK_MS;
  const now = deps.now();
  const missing =
    state.grants.size === 0
      ? outsideCores(state.outside, now, true) === null
      : state.sample === null || now - state.sample.at > OUTSIDE_WINDOW_MS;
  return missing ? FIRST_TICK_MS : HOLDER_CHECK_MS;
}

function setTick(ctx: CoreCtx, wait: number, always: boolean): void {
  const { state, deps } = ctx;
  state.tickTimer?.cancel();
  const { cancel } = deps.setTimer(() => {
    state.tickTimer = null;
    if (!always && !needed(ctx)) return;
    void runTick(ctx);
    armTick(ctx);
  }, wait);
  state.tickTimer = { cancel, due: deps.now() + wait };
}

/**
 * Sets the tick timer when there is work and none is set. Ticks are two seconds apart; the first
 * one after a quiet time comes sooner, and so does each one that a want on an empty machine needs.
 * When the last grant has ended, the machine is read at once and one tick follows, with or
 * without work: what it finds is outside work alone, and the next unit can start on it.
 */
export function armTick(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  if (state.stopped) return;
  if (state.emptied) {
    state.emptied = false;
    readMachine(ctx).catch((err: unknown) => ctx.report('sampling failed', err));
    setTick(ctx, FIRST_TICK_MS, true);
    return;
  }
  if (!needed(ctx)) return;
  const wait = tickWait(ctx);
  if (state.tickTimer !== null) {
    const sooner = deps.now() + wait < state.tickTimer.due;
    if (state.grants.size > 0 || !sooner) return;
  }
  setTick(ctx, wait, false);
}
