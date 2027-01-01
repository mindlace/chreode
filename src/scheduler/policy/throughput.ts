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
  coresOf,
  expectedBytes,
  loadOf,
  RECHECK_MS
} from './common.js';
import { resolveThroughputParams, THROUGHPUT_DEFAULTS, type ThroughputParams } from './params.js';

/** An older client names no worktree; its unit's directory stands in for one. */
function worktreeOf(unit: RunningUnit | WaitingUnit): string {
  return unit.worktree ?? unit.unit.cwd;
}

/** An agent is waiting on a single command, so it goes before the steps of a longer run. */
function isSingle(unit: WaitingUnit): boolean {
  return unit.origin === 'run' || unit.origin === 'direct';
}

/** Single commands first, oldest first; then the longest step, one with no history before it. */
function compareInWorktree(a: WaitingUnit, b: WaitingUnit): number {
  const single = isSingle(a);
  if (single !== isSingle(b)) return single ? -1 : 1;
  if (!single) {
    const aMs = a.estimate?.durationMs ?? Infinity;
    const bMs = b.estimate?.durationMs ?? Infinity;
    if (aMs !== bMs) return aMs > bMs ? -1 : 1;
  }
  return a.wantedAt - b.wantedAt;
}

/** The waiting units in the order they are to start: the worktree with the least share first. */
function inOrder(input: PolicyInput, budgetBytes: number, params: ThroughputParams): WaitingUnit[] {
  const groups = new Map<
    string,
    { units: WaitingUnit[]; oldest: number; bytes: number; cores: number }
  >();
  for (const unit of input.waiting) {
    const name = worktreeOf(unit);
    const group = groups.get(name) ?? { units: [], oldest: Infinity, bytes: 0, cores: 0 };
    group.units.push(unit);
    group.oldest = Math.min(group.oldest, unit.wantedAt);
    groups.set(name, group);
  }
  for (const unit of input.running) {
    const group = groups.get(worktreeOf(unit));
    if (group === undefined) continue;
    group.bytes += bytesOf(unit, params);
    group.cores += coresOf(unit);
  }
  // The sorts are stable, so a tie that is left goes to the unit that arrived first.
  return [...groups.values()]
    .map((group) => ({
      ...group,
      share: Math.max(group.bytes / budgetBytes, group.cores / input.machine.cores)
    }))
    .sort((a, b) => a.share - b.share || a.oldest - b.oldest)
    .flatMap((group) => group.units.sort(compareInWorktree));
}

/** The unit held longest for memory, once that is too long to let any other pass it. */
function claimant(order: WaitingUnit[], now: number, passLimitMs: number): WaitingUnit | null {
  let held: WaitingUnit | null = null;
  let heldSince = now - passLimitMs;
  for (const unit of order) {
    const since = unit.noRoomSince ?? null;
    if (since === null || since > heldSince || (held !== null && since === heldSince)) continue;
    held = unit;
    heldSince = since;
  }
  return held;
}

function decide(input: PolicyInput): PolicyDecision {
  const params = resolveThroughputParams(input.params);
  const reasons: Record<string, WaitReason> = {};
  const wait = (recheckInMs: number, braked: string[] = []): PolicyDecision => ({
    admit: null,
    braked,
    reasons,
    recheckInMs
  });

  // 1. nothing waiting
  if (input.waiting.length === 0) return wait(RECHECK_MS);

  const { budgetBytes, roomBytes, freeCores, coresFull } = loadOf(input, params);
  let order = inOrder(input, budgetBytes, params);
  // A unit held for too long goes first, on an empty machine too: others would take it again.
  const claim = claimant(order, input.now, params.passLimitMs);
  if (claim !== null) order = [claim, ...order.filter((unit) => unit !== claim)];

  const empty = input.running.length === 0;
  // 2. memory is thrashing, which never holds up an empty machine
  const signals = empty ? [] : brakeSignals(input, params);
  if (signals.length > 0) {
    for (const unit of order) reasons[unit.id] = { kind: 'brake', signals: [...signals] };
    return wait(BRAKE_RECHECK_MS, signals);
  }

  // 3. the first of the order on an empty machine, or the first that fits beside other work
  // A unit larger than the budget counts as all of it, so it runs by itself rather than never.
  const needed = (unit: WaitingUnit): number => Math.min(expectedBytes(unit, params), budgetBytes);
  const fits = (unit: WaitingUnit): boolean => empty || needed(unit) <= roomBytes;
  const first = claim === null ? order.find(fits) : fits(claim) ? claim : undefined;
  const admitted = empty || !coresFull ? first : undefined;
  order.forEach((unit, place) => {
    if (unit === admitted) return;
    if (!fits(unit)) {
      const freeBytes = Math.max(0, roomBytes);
      reasons[unit.id] = { kind: 'no-room', neededBytes: needed(unit), freeBytes };
    } else if (unit === first) {
      reasons[unit.id] = { kind: 'no-cores', neededCores: 1, freeCores };
    } else {
      reasons[unit.id] = { kind: 'ahead', units: place };
    }
  });
  if (admitted === undefined) return wait(RECHECK_MS);
  // The next unit is looked at right after this one, with no pause.
  return {
    admit: admitted.id,
    braked: [],
    reasons,
    recheckInMs: 0,
    cores: allowance(input.machine, freeCores)
  };
}

export const throughput: Policy = {
  name: 'throughput',
  version: 1,
  defaults: { ...THROUGHPUT_DEFAULTS },
  decide
};
