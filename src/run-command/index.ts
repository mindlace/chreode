import type { CommandFn, RunFlags } from '../scheduler/contract/index.js';
import type { CommandDeps } from '../signoff/command.js';

export const runCommand: CommandFn<RunFlags, CommandDeps> = () => {
  throw new Error('not implemented: runCommand');
};
