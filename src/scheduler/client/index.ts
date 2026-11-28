import { ENV, schedulerPaths, type RequestSpec, type Session } from '../contract/index.js';
import { resolveDeps, type ClientDeps } from './deps.js';
import { establish, scheduledSession, unavailableLine } from './scheduled.js';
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
  try {
    return scheduledSession(await establish(request, deps, deps.now() + deps.maxWaitMs), deps);
  } catch (error) {
    deps.log(unavailableLine(error instanceof Error ? error.message : String(error)));
    return serialSession(deps);
  }
}

export { queryStatus } from './query.js';
export { stopCommand } from './stop.js';
export { resolveDeps, type ClientDeps } from './deps.js';
export type { Channel, Transport } from './transport.js';
