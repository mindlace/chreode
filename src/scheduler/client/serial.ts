import { availableParallelism } from 'node:os';
import type { Release } from '../../lock/machine-lock.js';
import { defaultCores, ENV } from '../contract/env.js';
import { schedulerPaths } from '../contract/paths.js';
import { SchedulerCancelled, type Grant, type Session } from '../contract/session.js';
import type { ClientDeps } from './deps.js';
import { aborted } from './timing.js';

const IDLE_RELEASE = (): Promise<{ coRan: boolean }> => Promise.resolve({ coRan: false });

function grantFor(id: string, env: Record<string, string>): Grant {
  return { id, env, started: () => {}, onRequeue: () => {}, release: IDLE_RELEASE };
}

function cancelIfAborted(deps: ClientDeps): void {
  if (deps.signal?.aborted) throw new SchedulerCancelled('the run was cancelled');
}

export function serialSession(deps: ClientDeps): Session {
  const grant = grantFor('serial', {
    [ENV.grant]: 'serial',
    [ENV.cores]: String(defaultCores(availableParallelism()))
  });
  let taking: Promise<void> | null = null;
  let held: Release | null = null;
  let closed = false;
  let signalClosed: () => void = () => {};
  const closing = new Promise<void>((resolve) => {
    signalClosed = resolve;
  });

  async function take(): Promise<void> {
    const arriving = deps.lock(schedulerPaths(deps.env).leaderLock).acquire();
    const cancelled = Symbol('cancelled');
    const winner = await Promise.race([
      arriving,
      aborted(deps.signal).then(() => cancelled),
      closing.then(() => cancelled)
    ]);
    if (winner === cancelled) {
      arriving.then(
        (release) => release().catch(() => {}),
        () => {}
      );
      throw new SchedulerCancelled('the run was cancelled');
    }
    const release = winner as Release;
    if (closed) {
      await release();
      throw new SchedulerCancelled('the run was cancelled');
    }
    held = release;
  }

  return {
    mode: 'serial-fallback',
    async acquire() {
      cancelIfAborted(deps);
      if (closed) throw new SchedulerCancelled('the run was cancelled');
      if (taking === null) {
        taking = take();
        taking.catch(() => {
          taking = null;
        });
      }
      await taking;
      return grant;
    },
    async close() {
      closed = true;
      signalClosed();
      const release = held;
      held = null;
      if (release !== null) await release();
    }
  };
}

export function inheritedSession(deps: ClientDeps): Session {
  const grant = grantFor(deps.env[ENV.grant] ?? '', {});
  let closed = false;
  return {
    mode: 'inherited',
    acquire() {
      try {
        cancelIfAborted(deps);
      } catch (error) {
        return Promise.reject(error as Error);
      }
      if (closed) return Promise.reject(new SchedulerCancelled('the run was cancelled'));
      return Promise.resolve(grant);
    },
    close() {
      closed = true;
      return Promise.resolve();
    }
  };
}
