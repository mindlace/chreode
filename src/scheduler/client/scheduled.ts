import { ENV } from '../contract/env.js';
import type { SchedulerMessage } from '../contract/protocol.js';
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
import { aborted, TIMED_OUT, within } from './timing.js';
import type { Channel } from './transport.js';

export const RELEASE_LIMIT_MS = 5_000;

export interface Established {
  connected: Connected;
  request: RequestSpec;
}

export async function establish(
  request: Pick<RequestSpec, 'origin' | 'units'>,
  deps: ClientDeps,
  deadline: number
): Promise<Established> {
  const connected = await connectScheduler(deps, { start: true, deadline });
  const job = deps.env[ENV.job];
  const spec: RequestSpec = {
    requestId: deps.newId(),
    origin: request.origin,
    jobId: job === undefined || job === '' ? null : job,
    units: request.units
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

/** One connection to the scheduler, and whether this session closed it itself. */
interface Link {
  channel: Channel;
  open: boolean;
  closedByClient: boolean;
}

/** The acquire in progress: the unit it wants and the connection its want went out on. */
interface PendingWant {
  unitIndex: number;
  link: Link;
  resolve: (grant: Grant) => void;
  reject: (error: Error) => void;
}

/** A release in progress: the grant, the connection the grant came on, and how to answer it. */
interface PendingRelease {
  link: Link;
  answer: (coRan: boolean) => void;
}

type GrantMessage = Extract<SchedulerMessage, { type: 'grant' }>;

const ABORTED: unique symbol = Symbol('aborted');

const cancelled = (): SchedulerCancelled => new SchedulerCancelled('the run was cancelled');

export function scheduledSession(first: Established, deps: ClientDeps): Session {
  const request = first.request;
  const lastIndex = request.units.length - 1;
  const link = attach(first.connected.channel);
  let want: PendingWant | null = null;
  const releases = new Map<string, PendingRelease>();
  let lastUnitReleased = false;
  let closed = false;
  let lastLine: string | null = null;

  function attach(channel: Channel): Link {
    const attached: Link = { channel, open: true, closedByClient: false };
    channel.onMessage((message) => receive(attached, message));
    // A close this session did not cause is connection loss; Task 6 handles it.
    channel.onClose(() => {
      attached.open = false;
    });
    return attached;
  }

  function say(line: string): void {
    lastLine = line;
    deps.log(line);
  }

  function labelOf(unitIndex: number): string {
    return request.units[unitIndex]?.key.label ?? `unit ${unitIndex}`;
  }

  function receive(from: Link, message: SchedulerMessage): void {
    switch (message.type) {
      case 'queued': {
        if (want === null || want.link !== from || message.requestId !== request.requestId) return;
        const text = describeWait(message.reason);
        deps.onWait(text);
        const line = waitLine(labelOf(want.unitIndex), text);
        if (line !== lastLine) say(line);
        return;
      }
      case 'grant': {
        if (want === null || want.link !== from) return;
        if (message.requestId !== request.requestId || message.unitIndex !== want.unitIndex) return;
        const taken = want;
        want = null;
        deps.onWait(null);
        taken.resolve(grantOf(message, from));
        return;
      }
      case 'released': {
        const pending = releases.get(message.grantId);
        if (pending === undefined || pending.link !== from) return;
        releases.delete(message.grantId);
        pending.answer(message.coRan);
        return;
      }
      case 'error': {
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
    return {
      id: grantId,
      env: { [ENV.grant]: grantId, [ENV.telemetry]: message.telemetryPath },
      started(rootPid, pgid) {
        if (closed) return;
        from.channel.send({ type: 'started', grantId, rootPid, pgid });
      },
      release(outcome) {
        if (closed) return Promise.resolve({ coRan: false });
        if (unitIndex === lastIndex) lastUnitReleased = true;
        const answered = new Promise<boolean>((answer) => {
          releases.set(grantId, { link: from, answer });
        });
        from.channel.send({ type: 'release', grantId, outcome });
        return within(answered, RELEASE_LIMIT_MS, deps).then((coRan) => {
          if (coRan !== TIMED_OUT) return { coRan };
          releases.delete(grantId);
          say(`[chreode] the scheduler did not answer the release of ${labelOf(unitIndex)}`);
          return { coRan: false };
        });
      }
    };
  }

  function shutdown(sendCancel: boolean): void {
    if (closed) return;
    closed = true;
    if (sendCancel) link.channel.send({ type: 'cancel', requestId: request.requestId });
    link.closedByClient = true;
    link.channel.close();
    const waiting = want;
    want = null;
    waiting?.reject(cancelled());
    for (const pending of releases.values()) pending.answer(false);
    releases.clear();
  }

  return {
    mode: 'scheduled',
    acquire(unitIndex, opts = {}) {
      if (deps.signal?.aborted) {
        shutdown(true);
        return Promise.reject(cancelled());
      }
      if (closed) return Promise.reject(cancelled());
      const limit = opts.maxWaitMs ?? deps.maxWaitMs;
      const granted = new Promise<Grant>((resolve, reject) => {
        want = { unitIndex, link, resolve, reject };
      });
      link.channel.send({
        type: 'want',
        requestId: request.requestId,
        unitIndex,
        attempt: opts.attempt ?? 1,
        exclusive: opts.exclusive ?? false,
        holderPid: null
      });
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
        return result;
      });
    },
    close() {
      shutdown(!lastUnitReleased);
      return Promise.resolve();
    }
  };
}
