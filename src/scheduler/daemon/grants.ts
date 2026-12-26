import type { LogRecord, UnitOutcome } from '../contract/index.js';
import { nearPeak } from './cpu.js';
import { telemetryPath, type CoreCtx, type GrantEntry, type RequestEntry } from './state.js';

/**
 * Ends a grant. It never throws and does not run the admission step; its caller does.
 * Each part is tried on its own, so one failing leaves the others to run.
 */
export function endGrant(
  ctx: CoreCtx,
  grant: GrantEntry,
  outcome: UnitOutcome
): { coRan: boolean } {
  const { state, deps } = ctx;
  const path = telemetryPath(deps.paths, grant.grantId);
  const coRan = grant.overlapped.size > 0;

  try {
    const records = deps.readTelemetry(path);
    if (records.length > 0) {
      deps.log.append({ v: 1, at: deps.now(), type: 'telemetry', grantId: grant.grantId, records });
    }
  } catch (err) {
    ctx.report('telemetry failed', err);
  }
  try {
    deps.removeFile(path);
  } catch (err) {
    ctx.report('telemetry removal failed', err);
  }

  const release: LogRecord = {
    v: 1,
    at: deps.now(),
    type: 'release',
    grantId: grant.grantId,
    outcome,
    coRan,
    coRanWith: [...grant.overlapped.values()],
    peakFootprintBytes: grant.peakFootprintBytes,
    peakRssBytes: grant.peakRssBytes,
    cpuMs: grant.cpuMs,
    peakCores: nearPeak(grant.coreRates)
  };
  try {
    deps.log.append(release);
  } catch (err) {
    ctx.report('release record failed', err);
  }
  try {
    state.history?.observe(grant.record);
    state.history?.observe(release);
  } catch (err) {
    ctx.report('history failed', err);
  }

  state.grants.delete(grant.grantId);
  state.grantsEnded += 1;
  if (state.grants.size === 0) {
    // A process that ended unseen left its CPU in these readings as outside work.
    state.outside = [];
    state.emptied = true;
    state.emptiedAt = deps.now();
  }
  grant.request.grantId = null;
  if (grant.unitIndex === grant.request.spec.units.length - 1) {
    grant.request.lastUnitReleased = true;
  }
  return { coRan };
}

/**
 * Grants the request's pending want, with the policy's allowance when it gave one. The caller
 * has checked that the request has a want.
 */
export function makeGrant(ctx: CoreCtx, request: RequestEntry, cores?: number): GrantEntry {
  const { state, deps } = ctx;
  const want = request.want;
  if (want === null) throw new Error('makeGrant needs a pending want');
  const grantId = deps.newId();
  const now = deps.now();
  const unit = request.spec.units[want.unitIndex];
  if (unit === undefined) throw new Error(`unit ${want.unitIndex} is outside the request`);
  const held = [...state.grants.values()];
  const allowance = cores === undefined ? {} : { cores };

  const record = {
    v: 1,
    at: now,
    type: 'grant',
    grantId,
    requestId: request.spec.requestId,
    unitIndex: want.unitIndex,
    attempt: want.attempt,
    exclusive: want.exclusive,
    unit,
    origin: request.spec.origin,
    waitMs: now - want.wantedAt,
    alongside: held.map((g) => g.grantId),
    ...allowance
  } as const;

  const grant: GrantEntry = {
    grantId,
    request,
    conn: request.conn,
    unitIndex: want.unitIndex,
    unit,
    attempt: want.attempt,
    exclusive: want.exclusive,
    grantedAt: now,
    holderPid: want.holderPid,
    root: want.holderPid === null ? null : { grantId, rootPid: want.holderPid, pgid: null },
    tree: null,
    footprintBytes: null,
    peakFootprintBytes: null,
    peakRssBytes: null,
    cpuMs: null,
    coreRates: [],
    liveCores: null,
    overlapped: new Map(),
    record
  };

  // Nothing is changed until the log has taken the record, so a failing log leaves no trace.
  deps.log.append(record);
  for (const other of held) {
    grant.overlapped.set(other.grantId, other.unit.key);
    other.overlapped.set(grantId, unit.key);
  }
  state.grants.set(grantId, grant);
  request.want = null;
  request.grantId = grantId;
  state.lastAdmissionAt = now;
  ctx.send(request.conn, {
    type: 'grant',
    grantId,
    requestId: request.spec.requestId,
    unitIndex: want.unitIndex,
    attempt: want.attempt,
    telemetryPath: telemetryPath(deps.paths, grantId),
    ...allowance
  });
  return grant;
}
