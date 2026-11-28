import type { DaemonDeps } from './types.js';

export { createCore } from './core.js';
export type { Connection, Core, DaemonDeps } from './types.js';

export function startDaemon(
  _env: NodeJS.ProcessEnv,
  _overrides?: Partial<DaemonDeps>
): Promise<number> {
  throw new Error('not implemented: startDaemon');
}
