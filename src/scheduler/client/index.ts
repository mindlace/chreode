import { ENV, schedulerPaths, type RequestSpec, type Session } from '../contract/index.js';
import { resolveDeps, type ClientDeps } from './deps.js';
import { cancelledSession, establish, scheduledSession, unavailableLine } from './scheduled.js';
import { inheritedSession, serialSession } from './serial.js';

/**
 * Opens the session a run takes its grants from: inherited under a parent's grant, serial when the
 * scheduler is disabled or unavailable, scheduled otherwise. It never rejects.
 */
export async function openSession(
  request: Pick<RequestSpec, 'origin' | 'units'>,
  over: Partial<ClientDeps> = {}
): Promise<Session> {
  const deps = resolveDeps(over);
  if (deps.env[ENV.grant]) return inheritedSession(deps);
  if (!schedulerPaths(deps.env).schedulerEnabled) return serialSession(deps);
  // A signal already aborted opens as usual and the first acquire cancels; an abort while
  // opening stops it at once.
  const signal = deps.signal?.aborted === true ? null : deps.signal;
  try {
    const deadline = deps.now() + deps.maxWaitMs;
    return scheduledSession(await establish(request, deps, deadline, undefined, signal), deps);
  } catch (error) {
    if (signal?.aborted === true) return cancelledSession();
    deps.log(unavailableLine(error instanceof Error ? error.message : String(error)));
    return serialSession(deps);
  }
}

export { queryStatus } from './query.js';
export { stopCommand } from './stop.js';
export { resolveDeps, type ClientDeps } from './deps.js';
export type { Channel, Transport } from './transport.js';
