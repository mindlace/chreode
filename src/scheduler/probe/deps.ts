import { execFile } from 'node:child_process';
import * as os from 'node:os';

export interface ProbeDeps {
  run: (file: string, args: readonly string[]) => Promise<string>;
  now: () => number;
  os: { loadavg(): number[]; freemem(): number };
}

/** execFile, utf8, timeout 5000 ms, maxBuffer 16 MiB; rejects on a non-zero exit. */
export const defaultRun: ProbeDeps['run'] = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 ** 2 },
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
