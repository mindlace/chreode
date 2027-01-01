import { SAMPLE_GAP_MS } from '../policy/brakes.js';
import type { CoreCtx } from './state.js';

/** How long memory pressure must stay critical before a step is stopped, and again before the
 *  next one is: a step that was asked has that long to end. */
export const REQUEUE_AFTER_MS = 10_000;

/**
 * Asks the client of the newest step to stop it and ask for it again, when memory pressure has
 * been critical for long enough. Only a unit whose request allows it is asked, once, and only
 * while another grant that has not been asked keeps running.
 */
export function stopNewest(ctx: CoreCtx): void {
  const { state, deps } = ctx;
  const now = deps.now();
  const { criticalSince, sample } = state;
  if (criticalSince === null || now - criticalSince < REQUEUE_AFTER_MS) return;
  if (sample === null || now - sample.at > SAMPLE_GAP_MS) return;

  // In the order they were granted.
  const staying = [...state.grants.values()].filter((g) => !g.stopping);
  if (staying.length < 2) return;
  const newest = staying
    .filter((g) => g.request.spec.mayRequeue === true && !g.request.requeued.has(g.unitIndex))
    .at(-1);
  if (newest === undefined) return;

  const { grantId, footprintBytes } = newest;
  deps.log.append({ v: 1, at: now, type: 'requeue', grantId, footprintBytes });
  newest.stopping = true;
  newest.request.requeued.set(newest.unitIndex, null);
  state.criticalSince = now;
  ctx.send(newest.conn, { type: 'requeue', grantId });
}
