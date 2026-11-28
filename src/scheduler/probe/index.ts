import type { Probe } from '../contract/index.js';
import { darwinProbe } from './darwin.js';
import { resolveDeps, type ProbeDeps } from './deps.js';
import { fallbackProbe } from './fallback.js';

export type { ProbeDeps } from './deps.js';

/** platform defaults to process.platform. */
export function createProbe(
  platform: NodeJS.Platform = process.platform,
  deps?: Partial<ProbeDeps>
): Probe {
  const resolved = resolveDeps(deps);
  return platform === 'darwin' ? darwinProbe(resolved) : fallbackProbe(resolved);
}
