import type { CommandFn, ReplayFlags, ReportFlags } from '../contract/index.js';

export const reportCommand: CommandFn<ReportFlags> = () => {
  throw new Error('not implemented: reportCommand');
};

export const replayCommand: CommandFn<ReplayFlags> = () => {
  throw new Error('not implemented: replayCommand');
};
