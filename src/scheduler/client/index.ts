import {
  ENV,
  schedulerPaths,
  type CommandFn,
  type RequestSpec,
  type SchedulerStatus,
  type Session,
  type SessionDeps
} from '../contract/index.js';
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

export function queryStatus(_deps?: Partial<SessionDeps>): Promise<SchedulerStatus | null> {
  throw new Error('not implemented: queryStatus');
}

export const stopCommand: CommandFn<Record<string, never>> = () => {
  throw new Error('not implemented: stopCommand');
};

export { resolveDeps, type ClientDeps } from './deps.js';
export type { Channel, Transport } from './transport.js';
