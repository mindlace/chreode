import type { GateOptions } from '../scheduler/contract/index.js';

export type { GateOptions };

export function gate(_options: GateOptions): void {
  throw new Error('not implemented: gate');
}
