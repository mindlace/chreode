import { isDeepStrictEqual } from 'node:util';
import {
  STALL_MS,
  type PolicyDecision,
  type PolicyInput,
  type RunningUnit,
  type WaitingUnit,
  type WaitReason
} from '../contract/index.js';
import { outsideCores } from './cpu.js';
import { makeGrant } from './grants.js';
import { reasonFor, waitingId, type CoreCtx, type RequestEntry } from './state.js';

interface Candidate {
  id: string;
  request: RequestEntry;
}

export function cancelRecheck(ctx: CoreCtx): void {
  ctx.state.recheck?.cancel();
  ctx.state.recheck = null;
}

/** Free cores move with every sample; a waiting client hears of whole ones only. */
function inWholeCores(reason: WaitReason): WaitReason {
  if (reason.kind !== 'no-cores') return reason;
  const { kind, neededCores, freeCores } = reason;
  return { kind, neededCores: Math.floor(neededCores), freeCores: Math.floor(freeCores) };
}

/** Gives a pending want a reason and tells its connection when it is new. */
function giveReason(ctx: CoreCtx, request: RequestEntry, reason: WaitReason): void {
  const want = request.want;
  if (want === null) return;
  want.reason = reason;
  const shown = reasonFor(request.conn, reason);
  const told = inWholeCores(shown);
  if (isDeepStrictEqual(want.told, told)) return;
  want.told = told;
  ctx.send(request.conn, {
    type: 'queued',
    requestId: request.spec.requestId,
    ahead: ctx.state.requests.indexOf(request),
    reason: shown
  });
}

function sharedHold(ctx: CoreCtx, request: RequestEntry): WaitReason | null {
  const want = request.want;
  if (want === null) return null;
  const holds = request.spec.units[want.unitIndex]?.holds ?? [];
  for (const resource of holds) {
    for (const grant of ctx.state.grants.values()) {
      if (grant.unit.holds.includes(resource)) {
        return { kind: 'holds', resource, heldBy: grant.unit.key };
      }
    }
  }
  return null;
}

/** Step 1: the first pending attempt-2 want runs alone, and is never a candidate. */
function rerunStep(ctx: CoreCtx, rerun: RequestEntry): void {
  const { state } = ctx;
  if (state.grants.size === 0) {
    // Its grant is exclusive, whatever the want said.
    (rerun.want as NonNullable<RequestEntry['want']>).exclusive = true;
    makeGrant(ctx, rerun);
  }
  const running = state.grants.size;
  const first = state.requests.find((r) => r.want?.attempt === 2);
  for (const r of state.requests) {
    if (r.want === null) continue;
    const role = r === first ? 'self' : 'other';
    giveReason(ctx, r, { kind: 'exclusive', role, running });
  }
}

/** Adds the time since the last step to the request that has waited on purpose since then. */
function countBusyWait({ state, deps }: CoreCtx): void {
  for (const request of state.requests) {
    if (request.busySince === null) continue;
    request.busyWaitedMs += Math.max(0, deps.now() - request.busySince);
    request.busySince = null;
  }
}

/**
 * The candidates of an empty machine, given in arrival order: those that wanted a unit before it
 * emptied come first. Nothing starts until it has been measured, and in that time the request whose
 * unit ended asks again; being older, it would take every turn. A want made as it emptied is late.
 */
function inTurn({ state }: CoreCtx, candidates: Candidate[]): Candidate[] {
  const { emptiedAt } = state;
  if (emptiedAt === null) return candidates;
  const waited = (c: Candidate): boolean => (c.request.want?.wantedAt ?? emptiedAt) < emptiedAt;
  return [...candidates.filter(waited), ...candidates.filter((c) => !waited(c))];
}

export function admissionStep(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  const history = state.history;
  if (history === null || state.stopped) return;

  cancelRecheck(ctx);
  countBusyWait(ctx);
  let candidates: Candidate[] = [];
  const rerun = state.requests.find((r) => r.want?.attempt === 2);
  if (rerun !== undefined) {
    // Step 1: the core follows the rerun itself; it leaves no candidate.
    rerunStep(ctx, rerun);
  } else {
    candidates = state.requests
      .filter((r) => r.want !== null)
      .map((r) => {
        const want = r.want as NonNullable<RequestEntry['want']>;
        return { id: waitingId(r.spec.requestId, want.unitIndex, want.attempt), request: r };
      });
  }

  const held = state.grants.size;
  if (held === 0) candidates = inTurn(ctx, candidates);
  const others: WaitReason = { kind: 'exclusive', role: 'other', running: held };

  // Step 3: a shared holds entry with a held grant.
  candidates = candidates.filter((c) => {
    const reason = sharedHold(ctx, c.request);
    if (reason === null) return true;
    giveReason(ctx, c.request, reason);
    return false;
  });

  // Step 4: an exclusive grant is held.
  if ([...state.grants.values()].some((g) => g.exclusive)) {
    for (const c of candidates) giveReason(ctx, c.request, others);
    candidates = [];
  }

  // Steps 5 and 6: an exclusive first attempt waits, and so does everything behind it.
  if (held > 0) {
    const at = candidates.findIndex((c) => c.request.want?.exclusive === true);
    if (at >= 0) {
      const own = candidates[at] as Candidate;
      giveReason(ctx, own.request, { kind: 'exclusive', role: 'self', running: held });
      for (const c of candidates.slice(at + 1)) giveReason(ctx, c.request, others);
      candidates = candidates.slice(0, at);
    }
  }

  // The stall note: the machine is empty and a candidate waits.
  if (candidates.length === 0) state.stallSince = null;
  else if (held === 0 && state.stallSince === null) state.stallSince = deps.now();

  // Step 7: ask the policy.
  const running: RunningUnit[] = [...state.grants.values()].map((g) => ({
    grantId: g.grantId,
    unit: g.unit,
    origin: g.request.spec.origin,
    grantedAt: g.grantedAt,
    exclusive: g.exclusive,
    estimate: history.estimate(g.unit.key),
    tree: g.tree,
    liveCores: g.liveCores
  }));
  const waiting: WaitingUnit[] = candidates.map((c) => {
    const want = c.request.want as NonNullable<RequestEntry['want']>;
    const unit = c.request.spec.units[want.unitIndex] as WaitingUnit['unit'];
    return {
      id: c.id,
      unit,
      origin: c.request.spec.origin,
      enqueuedAt: c.request.enqueuedAt,
      wantedAt: want.wantedAt,
      busyWaitedMs: c.request.busyWaitedMs,
      estimate: history.estimate(unit.key)
    };
  });
  const now = deps.now();
  const input: PolicyInput = {
    now,
    machine: deps.machine,
    sample: state.sample,
    previousSample: state.previousSample,
    running,
    waiting,
    lastAdmissionAt: state.lastAdmissionAt,
    outsideCores: outsideCores(state.outside, now, held === 0),
    params: deps.params
  };

  // Step 8: a policy that throws, or names a stranger, admits nothing.
  let decision: PolicyDecision | null = null;
  try {
    decision = deps.policy.decide(input);
    if (decision.admit !== null && !candidates.some((c) => c.id === decision?.admit)) {
      throw new Error(`the policy admitted ${decision.admit}, which is not a candidate`);
    }
  } catch (err) {
    ctx.report('policy failed', err);
    decision = null;
  }

  if (decision !== null) {
    state.braked = [...decision.braked];
    // A wait on purpose is no stall: the clock starts again at the next step.
    if (decision.deliberate === true) {
      state.stallSince = null;
      const head = candidates[0];
      if (head !== undefined) head.request.busySince = deps.now();
    }
    const ids = candidates.map((c) => c.id);
    // Nothing logged yet counts as no admission, no brake and no candidate.
    const previous = state.lastDecision ?? { admit: null, braked: [], ids: [] };
    if (
      decision.admit !== null ||
      previous.admit !== decision.admit ||
      !isDeepStrictEqual(previous.braked, decision.braked) ||
      !isDeepStrictEqual(previous.ids, ids)
    ) {
      deps.log.append({ v: 1, at: deps.now(), type: 'decision', input, decision });
      state.lastDecision = { admit: decision.admit, braked: [...decision.braked], ids };
    }
    for (const c of candidates) {
      const reason = decision.reasons[c.id];
      if (c.id !== decision.admit && reason !== undefined) giveReason(ctx, c.request, reason);
    }
    // Step 9: grant the named unit.
    const chosen = candidates.find((c) => c.id === decision?.admit);
    if (chosen !== undefined) {
      makeGrant(ctx, chosen.request, decision.cores ?? undefined);
      state.stallSince = null;
    }

    // Step 10: with a want still pending, the next step.
    if (state.requests.some((r) => r.want !== null)) {
      state.recheck = deps.setTimer(() => {
        state.recheck = null;
        try {
          admissionStep(ctx);
        } catch (err) {
          ctx.report('admission failed', err);
        }
      }, decision.recheckInMs);
    }
  }

  // The stall rule: an empty machine and a policy that admitted nothing for STALL_MS.
  const first = candidates[0];
  if (
    first !== undefined &&
    state.grants.size === 0 &&
    state.stallSince !== null &&
    deps.now() - state.stallSince >= STALL_MS
  ) {
    deps.log.append({
      v: 1,
      at: deps.now(),
      type: 'forced',
      unitId: first.id,
      rule: 'empty-machine'
    });
    makeGrant(ctx, first.request);
    state.stallSince = null;
    // With no want left pending, no next step is scheduled.
    if (!state.requests.some((r) => r.want !== null)) cancelRecheck(ctx);
  }
}
