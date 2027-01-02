import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENV } from './env.js';

export interface SchedulerPaths {
  dir: string;
  socket: string;
  logDir: string;
  telemetryDir: string;
  jobsDir: string;
  policyFile: string;
  daemonLog: string;
  leaderLock: string;
  schedulerEnabled: boolean;
  /** Whether the scheduler exits after IDLE_EXIT_MS without work. The machine's own stays up: once
   *  it is gone, the next client starts its own version, which may be older. */
  idleExit: boolean;
}

export const IDLE_EXIT_MS = 60_000;
export const HOLDER_CHECK_MS = 2_000;
export const STALL_MS = 30_000;

export interface PolicyFile {
  policy?: string;
  params?: Record<string, number>;
}

const MAX_SOCKET_BYTES = 100;

function given(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function defaultDir(): string {
  let home: string;
  try {
    home = homedir();
  } catch {
    home = '';
  }
  return home === '' ? join(tmpdir(), 'chreode-scheduler') : join(home, '.chreode', 'scheduler');
}

export function schedulerPaths(env: NodeJS.ProcessEnv = process.env): SchedulerPaths {
  const explicitDir = given(env[ENV.schedulerDir]);
  const explicitLock = given(env[ENV.lockPath]);
  const dir = explicitDir ?? defaultDir();
  const socket = join(dir, 'sock');
  const leaderLock =
    explicitLock ??
    (explicitDir !== undefined ? join(dir, 'leader.lock') : join(tmpdir(), 'chreode-signoff.lock'));
  const ci = env.CI;
  const ciSet = ci !== undefined && ci !== '' && ci !== 'false' && ci !== '0';
  const schedulerEnabled =
    env[ENV.noScheduler] !== '1' &&
    !(explicitLock !== undefined && explicitDir === undefined) &&
    !(ciSet && explicitDir === undefined) &&
    Buffer.byteLength(socket) <= MAX_SOCKET_BYTES;
  return {
    dir,
    socket,
    logDir: join(dir, 'log'),
    telemetryDir: join(dir, 'telemetry'),
    jobsDir: join(dir, 'jobs'),
    policyFile: join(dir, 'policy.json'),
    daemonLog: join(dir, 'daemon.log'),
    leaderLock,
    schedulerEnabled,
    idleExit: explicitDir !== undefined
  };
}
