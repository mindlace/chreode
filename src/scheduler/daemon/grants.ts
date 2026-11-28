import { telemetryPath, type CoreCtx, type GrantEntry, type RequestEntry } from './state.js';

/** Grants the request's pending want. The caller has checked that the request has one. */
export function makeGrant(ctx: CoreCtx, request: RequestEntry): GrantEntry {
  const { state, deps } = ctx;
  const want = request.want;
  if (want === null) throw new Error('makeGrant needs a pending want');
  const grantId = deps.newId();
  const now = deps.now();
  const unit = request.spec.units[want.unitIndex];
  if (unit === undefined) throw new Error(`unit ${want.unitIndex} is outside the request`);
  const held = [...state.grants.values()];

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
    alongside: held.map((g) => g.grantId)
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
    peakFootprintBytes: null,
    peakRssBytes: null,
    cpuMs: null,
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
    telemetryPath: telemetryPath(deps.paths, grantId)
  });
  return grant;
}
