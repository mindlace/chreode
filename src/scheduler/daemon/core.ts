import {
  PROTOCOL,
  type ClientMessage,
  type History,
  type LogRecord,
  type RequestSpec,
  type SchedulerMessage,
  type SchedulerStatus,
  type UnitOutcome,
  type UnitSpec
} from '../contract/index.js';
import { admissionStep, cancelRecheck } from './admission.js';
import { endGrant } from './grants.js';
import { armTick, runTick } from './sampling.js';
import {
  reasonFor,
  type ConnState,
  type CoreCtx,
  type CoreDeps,
  type CoreState,
  type GrantEntry,
  type RequestEntry
} from './state.js';
import type { Connection, Core } from './types.js';

type Reason = 'idle' | 'retired' | 'signal';

class Rejection extends Error {
  constructor(
    readonly code: Extract<SchedulerMessage, { type: 'error' }>['code'],
    message: string
  ) {
    super(message);
  }
}

const ORIGINS: readonly string[] = ['signoff', 'check', 'run', 'direct', 'burn-in'];
const OUTCOMES: readonly string[] = [
  'passed',
  'failed',
  'timed-out',
  'interrupted',
  'abandoned',
  'exited',
  'requeued'
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function isPid(v: unknown): v is number {
  return isInt(v) && v > 0;
}

function isUnit(v: unknown): v is UnitSpec {
  if (!isRecord(v) || !isRecord(v['key'])) return false;
  const key = v['key'];
  return (
    typeof key['repo'] === 'string' &&
    typeof key['label'] === 'string' &&
    typeof key['variant'] === 'string' &&
    typeof v['cwd'] === 'string' &&
    typeof v['command'] === 'string'
  );
}

function isRequest(v: unknown): v is RequestSpec {
  return (
    isRecord(v) &&
    typeof v['requestId'] === 'string' &&
    typeof v['origin'] === 'string' &&
    ORIGINS.includes(v['origin']) &&
    (v['jobId'] === null || typeof v['jobId'] === 'string') &&
    (v['worktree'] === undefined || typeof v['worktree'] === 'string') &&
    (v['mayRequeue'] === undefined || typeof v['mayRequeue'] === 'boolean') &&
    Array.isArray(v['units']) &&
    v['units'].length > 0 &&
    v['units'].every(isUnit)
  );
}

function isOutcome(v: unknown): v is UnitOutcome {
  return (
    isRecord(v) &&
    typeof v['state'] === 'string' &&
    OUTCOMES.includes(v['state']) &&
    (v['exitCode'] === null || isInt(v['exitCode'])) &&
    typeof v['durationMs'] === 'number'
  );
}

/** The message as the protocol types it, or null when its shape is wrong. */
function parse(raw: unknown): ClientMessage | null {
  if (!isRecord(raw)) return null;
  switch (raw['type']) {
    case 'hello':
      return typeof raw['protocol'] === 'number' &&
        typeof raw['chreodeVersion'] === 'string' &&
        isInt(raw['pid'])
        ? (raw as ClientMessage)
        : null;
    case 'enqueue':
      return isRequest(raw['request']) ? (raw as ClientMessage) : null;
    case 'want':
      return typeof raw['requestId'] === 'string' &&
        typeof raw['unitIndex'] === 'number' &&
        (raw['attempt'] === 1 || raw['attempt'] === 2) &&
        typeof raw['exclusive'] === 'boolean' &&
        (raw['holderPid'] === null || isPid(raw['holderPid']))
        ? (raw as ClientMessage)
        : null;
    case 'started':
      return typeof raw['grantId'] === 'string' &&
        isPid(raw['rootPid']) &&
        (raw['pgid'] === null || isPid(raw['pgid']))
        ? (raw as ClientMessage)
        : null;
    case 'release':
      return typeof raw['grantId'] === 'string' && isOutcome(raw['outcome'])
        ? (raw as ClientMessage)
        : null;
    case 'cancel':
      return typeof raw['requestId'] === 'string' ? (raw as ClientMessage) : null;
    case 'status':
      return raw as ClientMessage;
    default:
      return null;
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createCore(deps: CoreDeps): Core {
  const state: CoreState = {
    conns: new Set(),
    requests: [],
    grants: new Map(),
    history: null,
    retiring: false,
    stopped: false,
    sample: null,
    previousSample: null,
    thrashingSince: null,
    criticalSince: null,
    braked: [],
    lastAdmissionAt: null,
    idleSince: deps.now(),
    recheck: null,
    lastDecision: null,
    stallSince: null,
    ticks: 0,
    ticking: null,
    tickTimer: null
  };

  let resolveStopped: (reason: Reason) => void = () => {};
  const stopped = new Promise<Reason>((resolve) => {
    resolveStopped = resolve;
  });

  const ctx: CoreCtx = {
    state,
    deps,
    send(to, message) {
      try {
        to.conn.send(message);
      } catch (err) {
        ctx.report('send failed', err);
      }
    },
    report(what, err) {
      deps.error(`${what}: ${describe(err)}`);
    },
    afterChange() {
      updateIdle();
      armTick(ctx);
      admissionStep(ctx);
      checkRetired();
    }
  };

  function append(record: DistributiveOmit<LogRecord, 'v' | 'at'>): void {
    deps.log.append({ v: 1, at: deps.now(), ...record } as LogRecord);
  }

  function updateIdle(): void {
    const empty = state.conns.size === 0 && state.requests.length === 0 && state.grants.size === 0;
    if (!empty) state.idleSince = null;
    else state.idleSince ??= deps.now();
  }

  function changed(): void {
    ctx.afterChange();
  }

  function fail(code: Rejection['code'], message: string): never {
    throw new Rejection(code, message);
  }

  function removeConn(cs: ConnState): void {
    if (!cs.open) return;
    cs.open = false;
    state.conns.delete(cs);
    const removed = state.requests.filter((r) => r.conn === cs);
    state.requests = state.requests.filter((r) => r.conn !== cs);
    for (const request of removed) {
      const finished =
        request.lastUnitReleased && request.want === null && request.grantId === null;
      if (finished) continue;
      try {
        append({ type: 'cancel', requestId: request.spec.requestId, cause: 'disconnect' });
      } catch (err) {
        ctx.report('close failed', err);
      }
    }
    // A grant with a holder pid outlives its connection; the tick ends it when the pid is gone.
    const now = deps.now();
    for (const grant of [...state.grants.values()]) {
      if (grant.conn !== cs || grant.holderPid !== null) continue;
      endGrant(ctx, grant, {
        state: 'abandoned',
        exitCode: null,
        durationMs: now - grant.grantedAt
      });
    }
    changed();
  }

  function closeByCore(cs: ConnState): void {
    try {
      cs.conn.close();
    } catch (err) {
      ctx.report('close failed', err);
    }
    removeConn(cs);
  }

  function findRequest(cs: ConnState, requestId: string): RequestEntry {
    const request = state.requests.find((r) => r.spec.requestId === requestId);
    if (request === undefined || request.conn !== cs) {
      fail('unknown-request', `unknown request ${requestId}`);
    }
    return request;
  }

  /** A grant is known only to the connection of its request. */
  function findGrant(cs: ConnState, grantId: string): GrantEntry {
    const grant = state.grants.get(grantId);
    if (grant === undefined || grant.conn !== cs) fail('unknown-grant', `unknown grant ${grantId}`);
    return grant;
  }

  function status(cs: ConnState): SchedulerStatus {
    const pending = state.requests.filter((r) => r.want !== null);
    return {
      schedulerPid: process.pid,
      chreodeVersion: deps.chreodeVersion,
      policy: deps.policy.name,
      braked: [...state.braked],
      sample: state.sample,
      running: [...state.grants.values()].map((g) => ({
        grantId: g.grantId,
        unit: g.unit,
        origin: g.request.spec.origin,
        jobId: g.request.spec.jobId,
        grantedAt: g.grantedAt,
        footprintBytes: g.footprintBytes
      })),
      waiting: pending.map((r, ahead) => {
        const want = r.want as NonNullable<RequestEntry['want']>;
        return {
          requestId: r.spec.requestId,
          unit: r.spec.units[want.unitIndex] as UnitSpec,
          origin: r.spec.origin,
          jobId: r.spec.jobId,
          enqueuedAt: r.enqueuedAt,
          reason: reasonFor(cs, want.reason ?? { kind: 'ahead', units: ahead })
        };
      })
    };
  }

  /** A retiring core with no request and no grant has nothing left to serve. */
  function checkRetired(): void {
    if (
      state.retiring &&
      !state.stopped &&
      state.requests.length === 0 &&
      state.grants.size === 0
    ) {
      void stop('retired');
    }
  }

  /** The one way into retirement: it refuses hellos from now on, and stops when it has no work. */
  function retire(): void {
    state.retiring = true;
    checkRetired();
  }

  let stopping: Promise<void> | null = null;

  /** Stops once; later calls get the first call's promise. It never rejects. */
  function stop(reason: Reason): Promise<void> {
    stopping ??= doStop(reason);
    return stopping;
  }

  async function doStop(reason: Reason): Promise<void> {
    state.stopped = true;
    try {
      cancelRecheck(ctx);
      state.tickTimer?.cancel();
      state.tickTimer = null;
      await state.ticking;
    } catch (err) {
      ctx.report('stop failed', err);
    }
    try {
      append({ type: 'scheduler-stop', reason });
    } catch (err) {
      ctx.report('stop record failed', err);
    }
    // Closing here is not a disconnect: no request is cancelled and no grant is ended.
    for (const cs of [...state.conns]) {
      cs.open = false;
      state.conns.delete(cs);
      try {
        cs.conn.close();
      } catch (err) {
        ctx.report('close failed', err);
      }
    }
    resolveStopped(reason);
  }

  function refuseHello(cs: ConnState): void {
    const begins = !state.retiring;
    ctx.send(cs, { type: 'retiring' });
    closeByCore(cs);
    if (begins) retire();
  }

  function handle(cs: ConnState, message: ClientMessage): void {
    if (message.type === 'hello') {
      if (state.retiring) {
        refuseHello(cs);
        return;
      }
      cs.clientPid = message.pid;
      cs.knows = Array.isArray(message.knows) ? message.knows : [];
      ctx.send(cs, {
        type: 'welcome',
        protocol: PROTOCOL,
        chreodeVersion: deps.chreodeVersion,
        schedulerPid: process.pid
      });
      return;
    }
    if (cs.clientPid === null) fail('protocol', 'the first message must be hello');

    switch (message.type) {
      case 'enqueue': {
        const spec = message.request;
        if (state.requests.some((r) => r.spec.requestId === spec.requestId)) {
          fail('bad-message', `request ${spec.requestId} is already known`);
        }
        append({ type: 'enqueue', request: spec, clientPid: cs.clientPid });
        state.requests.push({
          spec,
          conn: cs,
          enqueuedAt: deps.now(),
          want: null,
          grantId: null,
          requeued: new Map(),
          lastUnitReleased: false
        });
        changed();
        return;
      }
      case 'want': {
        const request = findRequest(cs, message.requestId);
        if (request.grantId !== null || request.want !== null) {
          fail('bad-message', `request ${message.requestId} already has a grant or a want`);
        }
        if (
          !Number.isInteger(message.unitIndex) ||
          message.unitIndex < 0 ||
          message.unitIndex >= request.spec.units.length
        ) {
          fail('bad-message', `unit index ${message.unitIndex} is outside the request`);
        }
        request.want = {
          unitIndex: message.unitIndex,
          attempt: message.attempt,
          // An older client asks to rerun alone; a rerun shares the machine like any other unit.
          exclusive: message.exclusive && message.attempt === 1,
          holderPid: message.holderPid,
          wantedAt: deps.now(),
          noRoomSince: null,
          reason: null,
          told: null,
          toldKind: null
        };
        changed();
        return;
      }
      case 'started': {
        const grant = findGrant(cs, message.grantId);
        grant.root = { grantId: grant.grantId, rootPid: message.rootPid, pgid: message.pgid };
        changed();
        return;
      }
      case 'release': {
        const grant = findGrant(cs, message.grantId);
        const { coRan } = endGrant(ctx, grant, message.outcome);
        ctx.send(cs, { type: 'released', grantId: grant.grantId, coRan });
        changed();
        return;
      }
      case 'cancel': {
        const request = findRequest(cs, message.requestId);
        append({ type: 'cancel', requestId: request.spec.requestId, cause: 'client' });
        state.requests.splice(state.requests.indexOf(request), 1);
        request.want = null;
        changed();
        return;
      }
      case 'status':
        ctx.send(cs, { type: 'status', status: status(cs) });
        return;
    }
  }

  return {
    connect(conn: Connection) {
      const cs: ConnState = { conn, clientPid: null, knows: [], open: true };
      state.conns.add(cs);
      changed();
      return {
        receive(raw) {
          if (!cs.open || state.stopped) return;
          try {
            // A hello from a newer protocol retires the core whatever else it carries.
            if (isRecord(raw) && raw['type'] === 'hello' && typeof raw['protocol'] === 'number') {
              if (raw['protocol'] > PROTOCOL) {
                refuseHello(cs);
                return;
              }
            }
            if (cs.clientPid === null && !(isRecord(raw) && raw['type'] === 'hello')) {
              fail('protocol', 'the first message must be hello');
            }
            const message = parse(raw);
            if (message === null) fail('bad-message', 'the message is malformed');
            handle(cs, message);
          } catch (err) {
            if (err instanceof Rejection) {
              ctx.send(cs, { type: 'error', code: err.code, message: err.message });
              return;
            }
            ctx.report('handler failed', err);
            ctx.send(cs, { type: 'error', code: 'bad-message', message: describe(err) });
          }
        },
        closed() {
          removeConn(cs);
        }
      };
    },
    ready(history: History) {
      state.history = history;
      ctx.afterChange();
    },
    tick: () => runTick(ctx),
    retire,
    idleSince: () => state.idleSince,
    stop,
    stopped
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
