import type {
  Policy,
  PolicyDecision,
  PolicyInput,
  RunningUnit,
  WaitReason,
  WaitingUnit
} from '../contract/index.js';
import {
  allowance,
  BRAKE_RECHECK_MS,
  brakeSignals,
  bytesOf,
  expectedBytes,
  loadOf,
  RECHECK_MS
} from './common.js';
import { DEFAULTS, resolveParams } from './params.js';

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
  const { cores } = input.machine;
  const needed = (unit: WaitingUnit): number => expectedBytes(unit, params);
  const reasons: Record<string, WaitReason> = {};
  const decision = (
    admit: string | null,
    recheckInMs: number,
    braked: string[] = []
  ): PolicyDecision => ({ admit, braked, reasons, recheckInMs });
  // The next unit is looked at right after this one, with no pause.
  const admission = (id: string, freeCores: number): PolicyDecision => ({
    ...decision(id, 0),
    cores: allowance(input.machine, freeCores)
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
  const { roomBytes: room, freeCores, coresFull } = loadOf(input, params);
  const isShort = (unit: WaitingUnit | RunningUnit): boolean =>
    unit.estimate !== null && unit.estimate.durationMs <= params.shortUnitMs;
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
  const shortUsed = running
    .filter(isShort)
    .reduce((total, unit) => total + bytesOf(unit, params), 0);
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
