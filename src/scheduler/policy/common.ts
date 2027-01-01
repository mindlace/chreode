import type { MachineInfo, PolicyInput, RunningUnit, WaitingUnit } from '../contract/index.js';
import { SAMPLE_GAP_MS, thrashSignals } from './brakes.js';
import type { SharedParams } from './params.js';

export const RECHECK_MS = 5000;
export const BRAKE_RECHECK_MS = 2000;

/** What the running units take of the machine, and what is left for one more. */
export interface Load {
  budgetBytes: number;
  /** What is left of the budget; below zero when the running units use more than it. */
  roomBytes: number;
  freeCores: number;
  /** All but one of the cores are in use, so nothing more starts beside them. */
  coresFull: boolean;
}

/** The cores a unit uses now; until that has been read, its past peak, or 1 with no history. */
export function coresOf(unit: RunningUnit): number {
  return unit.liveCores ?? unit.estimate?.peakCores ?? 1;
}

/** What a unit's history says it needs, and no less than it had reached when it was stopped. */
export function expectedBytes(unit: WaitingUnit | RunningUnit, params: SharedParams): number {
  return Math.max(unit.estimate?.peakBytes ?? params.unknownBytes, unit.minBytes ?? 0);
}

/** What a running unit is expected to need, or what it uses now when that is more. */
export function bytesOf(unit: RunningUnit, params: SharedParams): number {
  const live = unit.tree?.footprintBytes ?? unit.tree?.rssBytes ?? 0;
  return Math.max(expectedBytes(unit, params), live);
}

export function loadOf(input: PolicyInput, params: SharedParams): Load {
  const { cores, totalMemBytes } = input.machine;
  let used = 0;
  let usedCores = 0;
  for (const unit of input.running) {
    used += bytesOf(unit, params);
    usedCores += coresOf(unit);
  }
  const budgetBytes = totalMemBytes * params.memFraction;
  return {
    budgetBytes,
    roomBytes: budgetBytes - used,
    freeCores: Math.max(0, cores - usedCores),
    coresFull: usedCores >= cores - 1
  };
}

/** The cores to offer a unit that starts: the free ones or half the machine, whichever is more. */
export function allowance(machine: MachineInfo, freeCores: number): number {
  return Math.max(1, Math.floor(Math.max(freeCores, machine.cores / 2)));
}

/** The signals to hold work back for: memory has thrashed for long enough, and still does. */
export function brakeSignals(input: PolicyInput, params: SharedParams): string[] {
  const { now, sample } = input;
  const since = input.thrashingSince ?? null;
  if (sample === null || since === null || now - since < params.brakeAfterMs) return [];
  if (now - sample.at > SAMPLE_GAP_MS) return [];
  return thrashSignals(sample, input.previousSample, params);
}
