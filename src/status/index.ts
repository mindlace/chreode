import type { CommandFn } from '../scheduler/contract/index.js';

export const statusCommand: CommandFn<{ json?: boolean }> = () => {
  throw new Error('not implemented: statusCommand');
};
