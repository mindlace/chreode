import { ENV } from '../contract/env.js';
import type { ClientMessage, SchedulerMessage } from '../contract/protocol.js';
import {
  SchedulerCancelled,
  SchedulerWaitTimeout,
  type Grant,
  type Session
} from '../contract/session.js';
import type { RequestSpec } from '../contract/units.js';
import { describeWait } from '../contract/wait.js';
import { connectScheduler, type Connected } from './connect.js';
import type { ClientDeps } from './deps.js';
import { serialSession } from './serial.js';
import { aborted, TIMED_OUT, within } from './timing.js';
import type { Channel } from './transport.js';
import { worktreeRoot } from './worktree.js';

export const RELEASE_LIMIT_MS = 5_000;

export interface Established {
  connected: Connected;
  request: RequestSpec;
}

/**
 * Connects, starting the scheduler when needed, and enqueues the request. `signal` (when given)
 * stops it at once; it then rejects and has enqueued nothing.
 */
export async function establish(
  request: Pick<RequestSpec, 'origin' | 'units' | 'mayRequeue'>,
  deps: ClientDeps,
  deadline: number,
  stopped?: () => boolean,
  signal: AbortSignal | null = null
): Promise<Established> {
  const connected = await connectScheduler(deps, {
    start: true,
    deadline,
    stopped,
    signal,
    onRetiring: deps.log
  });
  if (signal?.aborted) {
    connected.channel.close();
    throw cancelled();
  }
  const job = deps.env[ENV.job];
  const cwd = request.units[0]?.cwd;
  const spec: RequestSpec = {
    requestId: deps.newId(),
    origin: request.origin,
    jobId: job === undefined || job === '' ? null : job,
    // A scheduler from before 1.0 refuses a unit without `holds`, and every later one ignores it.
    units: request.units.map((unit) => ({ ...unit, holds: [] })),
    ...(cwd === undefined ? {} : { worktree: worktreeRoot(cwd) }),
    ...(request.mayRequeue === undefined ? {} : { mayRequeue: request.mayRequeue })
  };
  connected.channel.send({ type: 'enqueue', request: spec });
  return { connected, request: spec };
}

export function waitLine(label: string, text: string): string {
  return `[chreode] ${label}: ${text}`;
}

export function unavailableLine(why: string): string {
  return `[chreode] scheduler unavailable (${why}); running serially`;
}

/**
 * One connection to the scheduler, whether this session closed it itself, and the grants that
 * arrived on it and have not been released (grant id to unit index).
 */
interface Link {
  channel: Channel;
  open: boolean;
  closedByClient: boolean;
  held: Map<string, number>;
}

/**
 * The acquire in progress: the unit it wants, the connection its want went out on (null while it
 * is connecting), the deadline its limit sets, and whether it has used its one reconnection.
 */
interface PendingWant {
  unitIndex: number;
  attempt: 1 | 2;
  exclusive: boolean;
  deadline: number;
  link: Link | null;
  reconnected: boolean;
  resolve: (outcome: Grant | typeof FELL_BACK) => void;
  reject: (error: Error) => void;
}

/**
 * A release in progress: the connection the grant came on, the unit it ran, and how to answer it.
 */
interface PendingRelease {
  link: Link;
  unitIndex: number;
  answer: (coRan: boolean) => void;
}

type GrantMessage = Extract<SchedulerMessage, { type: 'grant' }>;

const ABORTED: unique symbol = Symbol('aborted');
const FELL_BACK: unique symbol = Symbol('fell-back');

const cancelled = (): SchedulerCancelled => new SchedulerCancelled('the run was cancelled');

/**
 * What an opening that the signal stopped returns: to its caller it is the session an opening
 * under an already aborted signal returns, so its first acquire rejects with SchedulerCancelled.
 */
export function cancelledSession(): Session {
  return {
    mode: 'scheduled',
    acquire: () => Promise.reject(cancelled()),
    close: () => Promise.resolve()
  };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Runs a send or close on a connection that is ending anyway; a throw from it changes nothing. */
function quietly(act: () => void): void {
  try {
    act();
  } catch {
    // the connection is ending either way
  }
}

export function scheduledSession(first: Established, deps: ClientDeps): Session {
  let request = first.request;
  const lastIndex = request.units.length - 1;
  let link = attach(first.connected.channel);
  let want: PendingWant | null = null;
  let serial: Session | null = null;
  const releases = new Map<string, PendingRelease>();
  /** How to tell each grant not yet released that it is to be stopped. */
  const requeues = new Map<string, () => void>();
  let lastUnitReleased = false;
  let closed = false;
  let lastLine: string | null = null;

  function attach(channel: Channel): Link {
    const attached: Link = { channel, open: true, closedByClient: false, held: new Map() };
    channel.onMessage((message) => receive(attached, message));
    channel.onClose(() => gone(attached));
    return attached;
  }

  /** `from` closed. Runs once per connection, however many ways its end is noticed. */
  function gone(from: Link): void {
    if (!from.open) return;
    from.open = false;
    if (!from.closedByClient && !closed) lost(from);
  }

  /** Sends on `to`; a send that throws means that connection is lost, and nothing is thrown. */
  function transmit(to: Link, message: ClientMessage): void {
    try {
      to.channel.send(message);
    } catch {
      quietly(() => to.channel.close());
      gone(to);
    }
  }

  function say(line: string): void {
    lastLine = line;
    deps.log(line);
  }

  function labelOf(unitIndex: number): string {
    return request.units[unitIndex]?.key.label ?? `unit ${unitIndex}`;
  }

  /** The scheduler side of `from` went away: this session's own close did not cause it. */
  function lost(from: Link): void {
    for (const unitIndex of from.held.values()) {
      say(`[chreode] scheduler lost; ${labelOf(unitIndex)} keeps running`);
    }
    from.held.clear();
    for (const [grantId, pending] of releases) {
      if (pending.link !== from) continue;
      releases.delete(grantId);
      pending.answer(false);
    }
    const pending = want;
    if (pending === null || pending.link !== from) return;
    if (pending.reconnected) {
      fallBack('[chreode] scheduler lost twice; running serially');
      return;
    }
    pending.reconnected = true;
    pending.link = null;
    void connectFor(pending);
  }

  /** Opens a new connection, enqueues the whole request under a new id, and sends the want. */
  async function connectFor(pending: PendingWant): Promise<void> {
    // Once the acquire has ended (limit, abort or close), the connection stops and opens nothing.
    const ended = (): boolean => closed || want !== pending;
    let next: Established;
    try {
      next = await establish(request, deps, pending.deadline, ended, deps.signal);
    } catch (error) {
      // An abort ends the acquire, which may not have noticed it yet: that is no fall-back.
      if (!ended() && deps.signal?.aborted !== true) fallBack(unavailableLine(errorText(error)));
      return;
    }
    if (ended()) {
      // The acquire ended just as the connection was made: withdraw the new request.
      const { channel } = next.connected;
      quietly(() => channel.send({ type: 'cancel', requestId: next.request.requestId }));
      quietly(() => channel.close());
      return;
    }
    request = next.request;
    lastUnitReleased = false;
    link = attach(next.connected.channel);
    sendWant(pending, link);
  }

  function sendWant(pending: PendingWant, to: Link): void {
    pending.link = to;
    transmit(to, {
      type: 'want',
      requestId: request.requestId,
      unitIndex: pending.unitIndex,
      attempt: pending.attempt,
      exclusive: pending.exclusive,
      holderPid: null
    });
  }

  /** Turns the session serial and hands the pending acquire over to it. */
  function fallBack(line: string): void {
    say(line);
    serial = serialSession(deps);
    const pending = want;
    want = null;
    deps.onWait(null);
    pending?.resolve(FELL_BACK);
  }

  function receive(from: Link, message: SchedulerMessage): void {
    switch (message.type) {
      case 'queued': {
        if (want === null || want.link !== from || message.requestId !== request.requestId) return;
        const text = describeWait(message.reason);
        deps.onWait(text);
        const line = waitLine(labelOf(want.unitIndex), text);
        if (deps.quietWaits !== true && line !== lastLine) say(line);
        return;
      }
      case 'grant': {
        if (want === null || want.link !== from) return;
        if (message.requestId !== request.requestId || message.unitIndex !== want.unitIndex) return;
        const taken = want;
        want = null;
        deps.onWait(null);
        from.held.set(message.grantId, message.unitIndex);
        taken.resolve(grantOf(message, from));
        return;
      }
      case 'requeue':
        requeues.get(message.grantId)?.();
        return;
      case 'released': {
        const pending = releases.get(message.grantId);
        if (pending === undefined || pending.link !== from) return;
        releases.delete(message.grantId);
        pending.answer(message.coRan);
        return;
      }
      case 'error': {
        // A client has a want or a release outstanding, not both; a waiting release takes it.
        for (const [grantId, pending] of releases) {
          if (pending.link !== from) continue;
          releases.delete(grantId);
          say(
            `[chreode] the scheduler answered the release of ${labelOf(pending.unitIndex)} with an error: ${message.message}`
          );
          pending.answer(false);
          return;
        }
        if (want === null || want.link !== from) return;
        const failed = want;
        want = null;
        failed.reject(new Error(message.message));
        return;
      }
      default:
        return;
    }
  }

  function grantOf(message: GrantMessage, from: Link): Grant {
    const { grantId, unitIndex } = message;
    let released = false;
    let asked = false;
    let onAsked: () => void = () => {};
    requeues.set(grantId, () => {
      asked = true;
      onAsked();
    });
    return {
      id: grantId,
      env: {
        [ENV.grant]: grantId,
        [ENV.telemetry]: message.telemetryPath,
        ...(message.cores === undefined ? {} : { [ENV.cores]: String(message.cores) })
      },
      started(rootPid, pgid) {
        if (closed || !from.open) return;
        transmit(from, { type: 'started', grantId, rootPid, pgid });
      },
      onRequeue(fn) {
        onAsked = fn;
        if (asked) fn();
      },
      release(outcome) {
        from.held.delete(grantId);
        requeues.delete(grantId);
        // A second release of the same grant has nothing left to answer.
        if (released || closed || !from.open) return Promise.resolve({ coRan: false });
        released = true;
        if (unitIndex === lastIndex && outcome.state !== 'requeued') lastUnitReleased = true;
        const answered = new Promise<boolean>((answer) => {
          releases.set(grantId, { link: from, unitIndex, answer });
        });
        // A send that throws loses the connection, and the loss answers this release.
        transmit(from, { type: 'release', grantId, outcome });
        return within(answered, RELEASE_LIMIT_MS, deps).then((coRan) => {
          if (coRan !== TIMED_OUT) return { coRan };
          releases.delete(grantId);
          say(`[chreode] the scheduler did not answer the release of ${labelOf(unitIndex)}`);
          return { coRan: false };
        });
      }
    };
  }

  /** The last unit is released and the session has neither a pending want nor a held grant. */
  function finished(): boolean {
    return lastUnitReleased && want === null && link.held.size === 0;
  }

  function shutdown(sendCancel: boolean): void {
    if (closed) return;
    closed = true;
    if (link.open) {
      // The session's own close: a cancel that cannot be sent changes nothing, and is no loss.
      const { channel } = link;
      link.closedByClient = true;
      if (sendCancel) quietly(() => channel.send({ type: 'cancel', requestId: request.requestId }));
      quietly(() => channel.close());
    }
    const waiting = want;
    want = null;
    waiting?.reject(cancelled());
    for (const pending of releases.values()) pending.answer(false);
    releases.clear();
  }

  return {
    get mode() {
      return serial === null ? 'scheduled' : 'serial-fallback';
    },
    acquire(unitIndex, opts = {}) {
      if (serial !== null) return serial.acquire(unitIndex, opts);
      if (deps.signal?.aborted) {
        shutdown(true);
        return Promise.reject(cancelled());
      }
      if (closed) return Promise.reject(cancelled());
      const limit = opts.maxWaitMs ?? deps.maxWaitMs;
      const current: PendingWant = {
        unitIndex,
        attempt: opts.attempt ?? 1,
        exclusive: opts.exclusive ?? false,
        deadline: deps.now() + limit,
        link: null,
        reconnected: false,
        resolve: () => {},
        reject: () => {}
      };
      const granted = new Promise<Grant | typeof FELL_BACK>((resolve, reject) => {
        current.resolve = resolve;
        current.reject = reject;
      });
      want = current;
      // After a loss, this acquire connects anew before it wants; that is not its reconnection.
      if (link.open) sendWant(current, link);
      else void connectFor(current);
      const ending = Promise.race([
        granted,
        aborted(deps.signal).then((): typeof ABORTED => ABORTED)
      ]);
      return within(ending, limit, deps).then((result) => {
        if (result === TIMED_OUT) {
          want = null;
          shutdown(true);
          throw new SchedulerWaitTimeout(
            `waited ${limit} ms for ${labelOf(unitIndex)} without a grant`
          );
        }
        if (result === ABORTED) {
          want = null;
          shutdown(true);
          throw cancelled();
        }
        if (result === FELL_BACK) return (serial as Session).acquire(unitIndex, opts);
        return result;
      });
    },
    close() {
      shutdown(!finished());
      return serial === null ? Promise.resolve() : serial.close();
    }
  };
}
