import { schedulerPaths } from '../contract/paths.js';
import type { SchedulerMessage, SchedulerStatus } from '../contract/protocol.js';
import { connectScheduler } from './connect.js';
import { resolveDeps, type ClientDeps } from './deps.js';
import { TIMED_OUT, within } from './timing.js';

export const STATUS_LIMIT_MS = 5_000;

/**
 * Asks a running scheduler for its status. It never starts a scheduler, never retries, enqueues
 * nothing and never rejects: it resolves null when there is no answer to use.
 */
export async function queryStatus(over: Partial<ClientDeps> = {}): Promise<SchedulerStatus | null> {
  const deps = resolveDeps(over);
  if (!schedulerPaths(deps.env).schedulerEnabled) return null;
  try {
    const { channel } = await connectScheduler(deps, { start: false, deadline: deps.now() });
    try {
      const answer = new Promise<SchedulerMessage | null>((resolve) => {
        channel.onMessage((message) => resolve(message));
        channel.onClose(() => resolve(null));
      });
      channel.send({ type: 'status' });
      const result = await within(answer, STATUS_LIMIT_MS, deps);
      return result === TIMED_OUT || result === null || result.type !== 'status'
        ? null
        : result.status;
    } finally {
      channel.close();
    }
  } catch {
    return null;
  }
}
