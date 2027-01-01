import type {
  Policy,
  PolicyDecision,
  PolicyInput,
  RunningUnit,
  WaitReason,
  WaitingUnit
} from '../contract/index.js';
import { SAMPLE_GAP_MS, thrashSignals } from './brakes.js';
import { DEFAULTS, resolveParams, type FitFifoParams } from './params.js';

const RECHECK_MS = 5000;
const BRAKE_RECHECK_MS = 2000;

/** The cores a unit uses now; until that has been read, its past peak, or 1 with no history. */
function coresOf(unit: RunningUnit): number {
  return unit.liveCores ?? unit.estimate?.peakCores ?? 1;
}

function liveBytes(unit: RunningUnit): number {
  return unit.tree?.footprintBytes ?? unit.tree?.rssBytes ?? 0;
}

function earliestEnd(running: RunningUnit[]): number | null {
  let earliest: number | null = null;
  for (const unit of running) {
    if (unit.estimate === null) continue;
    const end = unit.grantedAt + unit.estimate.durationMs;
    if (earliest === null || end < earliest) earliest = end;
  }
  return earliest;
}

/** The signals to hold work back for: memory has thrashed for long enough, and still does. */
function brakeSignals(input: PolicyInput, params: FitFifoParams): string[] {
  const { now, sample } = input;
  const since = input.thrashingSince ?? null;
  if (sample === null || since === null || now - since < params.brakeAfterMs) return [];
  if (now - sample.at > SAMPLE_GAP_MS) return [];
  return thrashSignals(sample, input.previousSample, params);
}

function decide(input: PolicyInput): PolicyDecision {
  const params = resolveParams(input.params);
  const { now, running, waiting } = input;
  const { cores } = input.machine;
  const needed = (unit: WaitingUnit): number => unit.estimate?.peakBytes ?? params.unknownBytes;
  const reasons: Record<string, WaitReason> = {};
  const decision = (
    admit: string | null,
    recheckInMs: number,
    braked: string[] = []
  ): PolicyDecision => ({ admit, braked, reasons, recheckInMs });
  // The next unit is looked at right after this one, with no pause.
  const admission = (id: string, freeCores: number): PolicyDecision => ({
    ...decision(id, 0),
    cores: Math.max(1, Math.floor(Math.max(freeCores, cores / 2)))
  });
  // Every waiting unit other than the head and the admitted one is "ahead".
  const markAhead = (admitted: string | null): void => {
    waiting.forEach((unit, index) => {
      if (index > 0 && unit.id !== admitted) reasons[unit.id] = { kind: 'ahead', units: index };
    });
  };
  const refuseAll = (reason: WaitReason): void => {
    for (const unit of waiting) reasons[unit.id] = reason;
  };

  // 1. nothing waiting
  if (waiting.length === 0) return decision(null, RECHECK_MS);
  const head = waiting[0];

  // 2. an empty machine never waits
  if (running.length === 0) {
    markAhead(head.id);
    return admission(head.id, cores);
  }

  // 3. memory is thrashing
  const signals = brakeSignals(input, params);
  if (signals.length > 0) {
    refuseAll({ kind: 'brake', signals: [...signals] });
    return decision(null, BRAKE_RECHECK_MS, signals);
  }

  // 4. the head fits: memory for what it is expected to need, and a core to start on
  let used = 0;
  let usedCores = 0;
  // What the short running units use: they are soon gone.
  let shortUsed = 0;
  const isShort = (unit: WaitingUnit | RunningUnit): boolean =>
    unit.estimate !== null && unit.estimate.durationMs <= params.shortUnitMs;
  for (const unit of running) {
    const bytes = Math.max(unit.estimate?.peakBytes ?? params.unknownBytes, liveBytes(unit));
    used += bytes;
    usedCores += coresOf(unit);
    if (isShort(unit)) shortUsed += bytes;
  }
  const room = input.machine.totalMemBytes * params.memFraction - used;
  const freeCores = Math.max(0, cores - usedCores);
  const coresFull = usedCores >= cores - 1;
  const fits = (unit: WaitingUnit): boolean => needed(unit) <= room;
  if (fits(head) && !coresFull) {
    markAhead(head.id);
    return admission(head.id, freeCores);
  }
  reasons[head.id] = fits(head)
    ? { kind: 'no-cores', neededCores: 1, freeCores }
    : { kind: 'no-room', neededBytes: needed(head), freeBytes: Math.max(0, room) };
  if (coresFull) {
    markAhead(null);
    return decision(null, RECHECK_MS);
  }

  // 5. backfill behind the head
  const end = earliestEnd(running);
  // A short unit may pass whatever the running units' ends, but only while longer work holds the
  // head back. Once short units alone do, no more pass, so a stream of them cannot starve the head.
  const heldByLong = needed(head) > room + shortUsed;
  const mayPass = (unit: WaitingUnit): boolean =>
    unit.estimate !== null &&
    ((end !== null && now + unit.estimate.durationMs <= end) || (heldByLong && isShort(unit)));
  const admit = waiting.slice(1).find((unit) => mayPass(unit) && fits(unit))?.id ?? null;
  markAhead(admit);
  return admit === null ? decision(null, RECHECK_MS) : admission(admit, freeCores);
}

export const fitFifo: Policy = {
  name: 'fit-fifo',
  version: 5,
  defaults: { ...DEFAULTS },
  decide
};
