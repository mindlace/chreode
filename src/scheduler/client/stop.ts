import type { CommandFn } from '../contract/commands.js';
import type { ClientDeps } from './deps.js';
import { queryStatus } from './query.js';

type StopDeps = ClientDeps & { kill: (pid: number) => void; write: (text: string) => void };

/** Sends SIGTERM to the scheduler `queryStatus` finds; says so when there is none. */
export const stopCommand: CommandFn<Record<string, never>, StopDeps> = async (
  _flags,
  _ctx,
  deps = {}
) => {
  const kill = deps.kill ?? ((pid: number) => process.kill(pid, 'SIGTERM'));
  const write = deps.write ?? ((text: string) => console.log(text));
  const status = await queryStatus(deps);
  if (status === null) {
    write('[chreode] no scheduler is running');
    return 0;
  }
  kill(status.schedulerPid);
  write(`[chreode] sent SIGTERM to the scheduler (pid ${status.schedulerPid})`);
  return 0;
};
