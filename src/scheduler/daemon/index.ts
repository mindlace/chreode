import type { SchedulerPaths } from '../contract/index.js';

export interface DaemonDeps {
  paths: SchedulerPaths;
}

export function startDaemon(
  _env: NodeJS.ProcessEnv,
  _overrides?: Partial<DaemonDeps>
): Promise<number> {
  throw new Error('not implemented: startDaemon');
}
