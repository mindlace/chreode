import type { MediatedCommand } from '../config/types.js';
import type { CommandFn } from '../scheduler/contract/index.js';

export { decideCommand } from './decide.js';

export { analyseScript } from './analyse.js';

export function sessionContext(_mediate: readonly MediatedCommand[]): string | null {
  throw new Error('not implemented: sessionContext');
}

export const hookCommand: CommandFn<Record<string, never>> = () => {
  throw new Error('not implemented: hookCommand');
};
