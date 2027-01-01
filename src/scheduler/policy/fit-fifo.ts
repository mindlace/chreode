import type {
  Policy,
  PolicyDecision,
  PolicyInput,
  RunningUnit,
  WaitReason,
  WaitingUnit
} from '../contract/index.js';
import { brakeSignals } from './brakes.js';
import { ceilingOf, DEFAULTS, resolveParams } from './params.js';

const RECHECK_MS = 5000;
const BRAKE_RECHECK_MS = 2000;
const BUSY_RECHECK_MS = 2000;
const UNMEASURED_RECHECK_MS = 500;
/** Rounding error in a sum of cores must not cost a unit its place, or a whole core. */
const CORE_EPSILON = 1e-6;

const coresFit = (needed: number, room: number): boolean => needed <= room + CORE_EPSILON;

function allowance(room: number, cores: number): number {
  return Math.max(1, Math.min(Math.floor(room + CORE_EPSILON), cores));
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

function decide(input: PolicyInput): PolicyDecision {
  const params = resolveParams(input.params);
  const { now, running, waiting } = input;
  const needed = (unit: WaitingUnit): number => unit.estimate?.peakBytes ?? params.unknownBytes;
  const cpuBudget = params.cpuFraction * input.machine.cores;
  const neededCores = (unit: WaitingUnit | RunningUnit): number =>
    Math.min(unit.estimate?.peakCores ?? params.unknownCores, cpuBudget);
  const reasons: Record<string, WaitReason> = {};
  const decision = (
    admit: string | null,
    recheckInMs: number,
    braked: string[] = []
  ): PolicyDecision => ({ admit, braked, reasons, recheckInMs });
  const admission = (id: string, coreRoom: number): PolicyDecision => ({
    ...decision(id, RECHECK_MS),
    cores: allowance(coreRoom, input.machine.cores)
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

  // 2. empty machine
  if (running.length === 0) {
    markAhead(head.id);
    if (input.outsideCores === null) {
      // Not on purpose: the stall rule covers a probe that never answers.
      reasons[head.id] = { kind: 'settling', ms: UNMEASURED_RECHECK_MS };
      return decision(null, UNMEASURED_RECHECK_MS);
    }
    const free = cpuBudget - (input.outsideCores ?? 0);
    const least = Math.min(neededCores(head), cpuBudget / 2);
    // Counted over the whole request, so a signoff of many steps waits this long once.
    const waitedMs = head.busyWaitedMs ?? now - head.wantedAt;
    if (coresFit(least, free) || waitedMs >= params.busyWaitMs) {
      // A suite told to use the little that is free could run into its step timeout.
      return admission(head.id, Math.max(free, least));
    }
    reasons[head.id] = { kind: 'no-cores', neededCores: least, freeCores: Math.max(0, free) };
    return { ...decision(null, BUSY_RECHECK_MS), deliberate: true };
  }

  // 3. settling
  if (input.lastAdmissionAt !== null && now - input.lastAdmissionAt < params.settleMs) {
    const ms = params.settleMs - (now - input.lastAdmissionAt);
    refuseAll({ kind: 'settling', ms });
    return decision(null, ms);
  }

  // 4. brake
  const signals = brakeSignals(input.sample, input.previousSample, input.machine.cores, params);
  if (signals.length > 0) {
    refuseAll({ kind: 'brake', signals: [...signals] });
    return decision(null, BRAKE_RECHECK_MS, [...signals]);
  }

  // 5. ceiling
  const max = ceilingOf(params, input.machine.cores);
  if (running.length >= max) {
    refuseAll({ kind: 'ceiling', running: running.length, max });
    return decision(null, RECHECK_MS);
  }

  // 6. head fits
  let used = 0;
  let usedCores = input.outsideCores ?? 0;
  // What the short running units use: they are soon gone.
  let shortUsed = 0;
  let shortCores = 0;
  const isShort = (unit: WaitingUnit | RunningUnit): boolean =>
    unit.estimate !== null && unit.estimate.durationMs <= params.shortUnitMs;
  for (const unit of running) {
    const bytes = Math.max(unit.estimate?.peakBytes ?? params.unknownBytes, liveBytes(unit));
    const cores = Math.max(neededCores(unit), unit.liveCores ?? 0);
    used += bytes;
    usedCores += cores;
    if (isShort(unit)) {
      shortUsed += bytes;
      shortCores += cores;
    }
  }
  const room = input.machine.totalMemBytes * params.memFraction - used;
  const coreRoom = cpuBudget - usedCores;
  const fits = (unit: WaitingUnit): boolean =>
    needed(unit) <= room && coresFit(neededCores(unit), coreRoom);
  if (fits(head)) {
    markAhead(head.id);
    return admission(head.id, coreRoom);
  }
  reasons[head.id] =
    needed(head) > room
      ? { kind: 'no-room', neededBytes: needed(head), freeBytes: Math.max(0, room) }
      : { kind: 'no-cores', neededCores: neededCores(head), freeCores: Math.max(0, coreRoom) };

  // 7-9. backfill behind the head
  const end = earliestEnd(running);
  // A short unit may pass whatever the running units' ends, but only while longer work holds the
  // head back. Once short units alone do, no more pass, so a stream of them cannot starve the head.
  const heldByLong =
    needed(head) > room + shortUsed || !coresFit(neededCores(head), coreRoom + shortCores);
  const mayPass = (unit: WaitingUnit): boolean =>
    unit.estimate !== null &&
    ((end !== null && now + unit.estimate.durationMs <= end) || (heldByLong && isShort(unit)));
  const admit = waiting.slice(1).find((unit) => mayPass(unit) && fits(unit))?.id ?? null;
  markAhead(admit);
  return admit === null ? decision(null, RECHECK_MS) : admission(admit, coreRoom);
}

export const fitFifo: Policy = {
  name: 'fit-fifo',
  version: 3,
  defaults: { ...DEFAULTS },
  decide
};
