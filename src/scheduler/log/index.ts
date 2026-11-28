import type { History } from '../contract/index.js';

export { openLog } from './writer.js';
export { readLog } from './reader.js';
export type { LogDeps } from './deps.js';

export function loadHistory(_logDir: string, _opts?: { days?: number }): History {
  throw new Error('not implemented: loadHistory');
}
