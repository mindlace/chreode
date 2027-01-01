import { isDeepStrictEqual } from 'node:util';
import {
  STALL_MS,
  type PolicyDecision,
  type PolicyInput,
  type RunningUnit,
  type WaitingUnit,
  type WaitReason
} from '../contract/index.js';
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

/**
 * Free cores and free memory move with every sample; a waiting client hears of whole cores and
 * whole gigabytes only.
 */
function inRoundFigures(reason: WaitReason): WaitReason {
  if (reason.kind === 'no-room') {
    return { ...reason, freeBytes: Math.floor(reason.freeBytes / 1e9) * 1e9 };
  }
  if (reason.kind !== 'no-cores') return reason;
  const { kind, neededCores, freeCores } = reason;
  return { kind, neededCores: Math.floor(neededCores), freeCores: Math.floor(freeCores) };
}

/**
 * The order of the queue moves with every sample, and with it each place and which unit is first
 * in line for a core. So a place in the queue is no news to a client that has one or was first.
 */
function onlyMoved(toldKind: WaitReason['kind'] | null, reason: WaitReason): boolean {
  return reason.kind === 'ahead' && (toldKind === 'ahead' || toldKind === 'no-cores');
}

/** Gives a pending want a reason and, with `tell`, tells its connection when it is new. */
function giveReason(ctx: CoreCtx, request: RequestEntry, reason: WaitReason, tell = true): void {
  const want = request.want;
  if (want === null) return;
  want.reason = reason;
  if (!tell || onlyMoved(want.toldKind, reason)) return;
  const shown = reasonFor(request.conn, reason);
  const told = inRoundFigures(shown);
  if (isDeepStrictEqual(want.told, told)) return;
  want.told = told;
  want.toldKind = reason.kind;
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

function worktreeOf(request: RequestEntry): { worktree?: string } {
  const { worktree } = request.spec;
  return worktree === undefined ? {} : { worktree };
}

export function admissionStep(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  // Work that starts on an empty machine is not blamed for pressure from before it.
  if (state.grants.size === 0) state.thrashingSince = null;
  const history = state.history;
  if (history === null || state.stopped) return;

  cancelRecheck(ctx);
  // Step 1: every pending want, a rerun like any other.
  let candidates: Candidate[] = state.requests
    .filter((r) => r.want !== null)
    .map((r) => {
      const want = r.want as NonNullable<RequestEntry['want']>;
      return { id: waitingId(r.spec.requestId, want.unitIndex, want.attempt), request: r };
    });

  const held = state.grants.size;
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
    liveCores: g.liveCores,
    ...worktreeOf(g.request)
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
      ...worktreeOf(c.request),
      noRoomSince: want.noRoomSince,
      estimate: history.estimate(unit.key)
    };
  });
  const input: PolicyInput = {
    now: deps.now(),
    machine: deps.machine,
    sample: state.sample,
    previousSample: state.previousSample,
    thrashingSince: state.thrashingSince,
    running,
    waiting,
    lastAdmissionAt: state.lastAdmissionAt,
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
    // The step that follows an admission at once sees the machine with the new unit on it, so
    // what this one says is out of date before it could be read.
    const tell = decision.admit === null || decision.recheckInMs > 0;
    for (const c of candidates) {
      const reason = decision.reasons[c.id];
      if (c.id === decision.admit || reason === undefined) continue;
      const want = c.request.want;
      if (want !== null && reason.kind === 'no-room') want.noRoomSince ??= input.now;
      giveReason(ctx, c.request, reason, tell);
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
