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
  const reasons: Record<string, WaitReason> = {};
  const decision = (
    admit: string | null,
    recheckInMs: number,
    braked: string[] = []
  ): PolicyDecision => ({ admit, braked, reasons, recheckInMs });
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
    return decision(head.id, RECHECK_MS);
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
  for (const unit of running) {
    used += Math.max(unit.estimate?.peakBytes ?? params.unknownBytes, liveBytes(unit));
  }
  const room = input.machine.totalMemBytes * params.memFraction - used;
  if (needed(head) <= room) {
    markAhead(head.id);
    return decision(head.id, RECHECK_MS);
  }
  reasons[head.id] = { kind: 'no-room', neededBytes: needed(head), freeBytes: Math.max(0, room) };

  // 7-9. backfill behind the head
  const end = earliestEnd(running);
  let admit: string | null = null;
  if (end !== null) {
    for (const unit of waiting.slice(1)) {
      if (unit.estimate !== null && needed(unit) <= room && now + unit.estimate.durationMs <= end) {
        admit = unit.id;
        break;
      }
    }
  }
  markAhead(admit);
  return decision(admit, RECHECK_MS);
}

export const fitFifo: Policy = {
  name: 'fit-fifo',
  version: 1,
  defaults: { ...DEFAULTS },
  decide
};
