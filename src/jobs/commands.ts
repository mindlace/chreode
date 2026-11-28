import type { CommandFn, JobsApi, WaitFlags, WatchIo } from '../scheduler/contract/index.js';

export function watchToEnd(
  _id: string,
  _opts: { waitMs: number | null; json: 'record' | 'report' | null },
  _io: WatchIo,
  _api?: JobsApi
): Promise<number> {
  throw new Error('not implemented: watchToEnd');
}

export const waitCommand: CommandFn<WaitFlags> = () => {
  throw new Error('not implemented: waitCommand');
};

export const cancelCommand: CommandFn<{ job: string }> = () => {
  throw new Error('not implemented: cancelCommand');
};

export const jobsCommand: CommandFn<{ all?: boolean; json?: boolean }> = () => {
  throw new Error('not implemented: jobsCommand');
};
