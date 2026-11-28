import type { CheckFlags, CommandFn } from '../scheduler/contract/index.js';
import type { CommandDeps } from '../signoff/command.js';

export const checkCommand: CommandFn<CheckFlags, CommandDeps> = () => {
  throw new Error('not implemented: checkCommand');
};
