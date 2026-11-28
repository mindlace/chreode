import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileLock, LOCK_MAX_WAIT_MS, type MachineLock } from '../../lock/machine-lock.js';
import type { SchedulerPaths } from '../contract/paths.js';
import type { SessionDeps } from '../contract/session.js';
import { startScheduler } from './spawn.js';
import { socketTransport, type Transport } from './transport.js';

export interface ClientDeps extends SessionDeps {
  transport: Transport;
  spawnScheduler: (paths: SchedulerPaths, env: NodeJS.ProcessEnv) => void;
  lock: (path: string) => MachineLock;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  newId: () => string;
  pid: number;
  chreodeVersion: string;
}

function packageVersion(): string {
  const file = new URL('../../../package.json', import.meta.url);
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

export function resolveDeps(over: Partial<ClientDeps> = {}): ClientDeps {
  const given = Object.fromEntries(
    Object.entries(over).filter(([, v]) => v !== undefined)
  ) as Partial<ClientDeps>;
  const log = given.log ?? ((m: string) => console.log(m));
  return {
    env: process.env,
    onWait: () => {},
    maxWaitMs: LOCK_MAX_WAIT_MS,
    signal: null,
    transport: socketTransport(),
    spawnScheduler: (paths, env) => startScheduler(paths, env),
    lock: (path) =>
      fileLock({
        label: 'signoff',
        lockPath: path,
        hint: 'The holder is another chreode signoff on this machine (any repo). Do not kill it; wait it out.',
        log
      }),
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    newId: randomUUID,
    pid: process.pid,
    chreodeVersion: packageVersion(),
    ...given,
    log
  };
}
