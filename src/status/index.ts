import { queryStatus } from '../scheduler/client/index.js';
import type { CommandFn } from '../scheduler/contract/index.js';
import { formatStatus } from './format.js';

export interface StatusDeps {
  queryStatus: typeof queryStatus;
  now: () => number;
  write: (text: string) => void;
}

const defaults: StatusDeps = {
  queryStatus,
  now: Date.now,
  write: (text) => {
    process.stdout.write(text);
  }
};

export const statusCommand: CommandFn<{ json?: boolean }, StatusDeps> = async (
  flags,
  _ctx,
  deps
) => {
  const { queryStatus: query, now, write } = { ...defaults, ...deps };
  const status = await query();
  if (status === null) {
    write('[chreode] no scheduler is running\n');
  } else if (flags.json) {
    write(JSON.stringify(status) + '\n');
  } else {
    write(formatStatus(status, now()) + '\n');
  }
  return 0;
};
