import { availableParallelism } from 'node:os';
import { defaultCores, ENV } from '../scheduler/contract/env.js';

export function workersFrom(max: number, env: NodeJS.ProcessEnv, available: number): number {
  const given = env[ENV.cores] ?? '';
  const cores = /^[1-9]\d*$/.test(given) ? Number(given) : defaultCores(available);
  return Math.max(1, Math.min(max, cores));
}

/**
 * How many workers a test config should start: the cores this unit may use, at most `max` and
 * at least 1. Call it after `gate()`, which sets the allowance.
 */
export function workers(max: number): number {
  return workersFrom(max, process.env, availableParallelism());
}
