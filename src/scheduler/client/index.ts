import { fileLock, type MachineLock } from '../../lock/machine-lock.js';
import {
  schedulerPaths,
  type CommandFn,
  type Grant,
  type RequestSpec,
  type SchedulerStatus,
  type Session,
  type SessionDeps
} from '../contract/index.js';

export interface StandInDeps extends SessionDeps {
  lock: (path: string) => MachineLock;
}

/**
 * The serial stand-in: it never tries the scheduler. With CHREODE_GRANT set the session is
 * inherited; otherwise it holds the machine lock from the first acquire until close.
 */
export function openSession(
  _request: Pick<RequestSpec, 'origin' | 'units'>,
  deps: Partial<StandInDeps> = {}
): Promise<Session> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((m: string) => void process.stdout.write(`${m}\n`));
  const lock =
    deps.lock ??
    ((path: string) =>
      fileLock({
        label: 'signoff',
        lockPath: path,
        hint: 'The holder is another chreode signoff on this machine (any repo). Do not kill it; wait it out.',
        log
      }));

  const inheritedId = env.CHREODE_GRANT;
  const grantFor = (id: string, grantEnv: Record<string, string>): Grant => ({
    id,
    env: grantEnv,
    started: () => {},
    release: () => Promise.resolve({ coRan: false })
  });

  if (inheritedId) {
    return Promise.resolve({
      mode: 'inherited',
      acquire: () => Promise.resolve(grantFor(inheritedId, {})),
      close: () => Promise.resolve()
    });
  }

  let release: (() => Promise<void>) | null = null;
  return Promise.resolve({
    mode: 'serial-fallback',
    acquire: async () => {
      release ??= await lock(schedulerPaths(env).leaderLock).acquire();
      return grantFor('serial', { CHREODE_GRANT: 'serial' });
    },
    close: async () => {
      const held = release;
      release = null;
      await held?.();
    }
  });
}

export function queryStatus(_deps?: Partial<SessionDeps>): Promise<SchedulerStatus | null> {
  throw new Error('not implemented: queryStatus');
}

export const stopCommand: CommandFn<Record<string, never>> = () => {
  throw new Error('not implemented: stopCommand');
};

export { resolveDeps, type ClientDeps } from './deps.js';
export type { Channel, Transport } from './transport.js';
