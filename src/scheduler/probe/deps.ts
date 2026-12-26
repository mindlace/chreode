import { execFile } from 'node:child_process';
import * as os from 'node:os';
import type { TreeRoot } from '../contract/index.js';

export interface ProbeDeps {
  run: (file: string, args: readonly string[]) => Promise<string>;
  now: () => number;
  os: {
    loadavg(): number[];
    freemem(): number;
    availableParallelism(): number;
    cpus(): { times: Record<'user' | 'nice' | 'sys' | 'idle' | 'irq', number> }[];
  };
}

/**
 * execFile, utf8, timeout 5000 ms, maxBuffer 16 MiB; rejects on a non-zero exit. Runs with the
 * process environment and LC_ALL=C so numbers print with a point; the parsers read C formats only.
 */
export const defaultRun: ProbeDeps['run'] = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 16 * 1024 ** 2,
        env: { ...process.env, LC_ALL: 'C' }
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      }
    );
  });

/** Fills each missing member: defaultRun, Date.now, node:os. */
export function resolveDeps(deps: Partial<ProbeDeps> = {}): ProbeDeps {
  return {
    run: deps.run ?? defaultRun,
    now: deps.now ?? Date.now,
    os: deps.os ?? os
  };
}

/** While a call is in flight, a call whose key is equal returns the same promise. */
export function shareInFlight<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  key: (...args: A) => string
): (...args: A) => Promise<R> {
  const inFlight = new Map<string, Promise<R>>();
  return (...args) => {
    const k = key(...args);
    const existing = inFlight.get(k);
    if (existing) return existing;
    const promise = fn(...args);
    inFlight.set(k, promise);
    const forget = () => {
      inFlight.delete(k);
    };
    promise.then(forget, forget);
    return promise;
  };
}

/** Starts the thunk now; a rejection or a synchronous throw gives null. Never rejects. */
export function attempt(fn: () => Promise<string>): Promise<string | null> {
  try {
    return fn().then(
      (out) => out,
      () => null
    );
  } catch {
    return Promise.resolve(null);
  }
}

/** The in-flight key of a trees call: the roots' identity and the footprint flag. */
export const treesKey = (roots: readonly TreeRoot[], opts: { footprint: boolean }): string =>
  JSON.stringify([roots.map((r) => [r.grantId, r.rootPid, r.pgid]), opts.footprint]);
