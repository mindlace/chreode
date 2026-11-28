import type { CommandFn } from '../contract/commands.js';
import type { ClientDeps } from './deps.js';
import { queryStatus } from './query.js';

const NONE_RUNNING = '[chreode] no scheduler is running';

const isGone = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH';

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
    write(NONE_RUNNING);
    return 0;
  }
  try {
    kill(status.schedulerPid);
  } catch (error) {
    // It exited between its status answer and the signal.
    if (!isGone(error)) throw error;
    write(NONE_RUNNING);
    return 0;
  }
  write(`[chreode] sent SIGTERM to the scheduler (pid ${status.schedulerPid})`);
  return 0;
};
