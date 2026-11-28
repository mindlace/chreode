import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { fileLock } from '../lock/machine-lock.js';
import { schedulerPaths } from '../scheduler/contract/index.js';
import type { InlineMain, JobsApi } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';
import { runJob as runJobWith } from './run.js';
import { defaultSpawnRunner } from './spawn-runner.js';
import { listJobs as listJobsWith, readJob as readJobWith } from './store.js';
import { submitJob as submitJobWith } from './submit.js';
import { cancelJob as cancelJobWith, watchJob as watchJobWith } from './watch.js';

export type { JobsDeps } from './deps.js';
export { QUEUED_LIMIT_MS, START_SLACK_MS } from './store.js';

export const SUBMIT_LOCK_POLL_MS = 50;
export const SUBMIT_LOCK_MAX_WAIT_MS = 60_000;

const lock = (path: string) =>
  fileLock({
    label: 'jobs',
    lockPath: path,
    pollMs: SUBMIT_LOCK_POLL_MS,
    maxWaitMs: SUBMIT_LOCK_MAX_WAIT_MS,
    log: () => {}
  });

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** When the process with this pid started, from `ps -o lstart=`; null when it cannot be read. */
function defaultStartOf(pid: number): number | null {
  if (process.platform === 'win32') return null;
  let text: string;
  try {
    text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch {
    return null;
  }
  // The form is `Sat Nov 28 10:40:00 2026`, in UTC.
  const m =
    /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(
      text.trim()
    );
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  const [day, hours, minutes, seconds, year] = [m[2], m[3], m[4], m[5], m[6]].map(Number);
  return Date.UTC(year, month, day, hours, minutes, seconds);
}

export function defaultJobsDeps(): JobsDeps {
  return {
    paths: () => schedulerPaths(process.env),
    fs: nodeFs,
    spawnRunner: defaultSpawnRunner,
    lock,
    pidAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    startOf: defaultStartOf,
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    onSigterm: (fn) => {
      process.on('SIGTERM', fn);
      return () => {
        process.off('SIGTERM', fn);
      };
    },
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    newId: () => randomBytes(4).toString('hex')
  };
}

export function createJobs(
  over: Partial<JobsDeps> = {}
): JobsApi & { runJob(id: string, main: InlineMain): Promise<number> } {
  const deps: JobsDeps = { ...defaultJobsDeps(), ...over };
  return {
    submitJob: (spec) => submitJobWith(deps, spec),
    watchJob: (id, opts) => watchJobWith(deps, id, opts),
    cancelJob: (id) => cancelJobWith(deps, id),
    readJob: (id) => readJobWith(deps, id),
    listJobs: (opts) => listJobsWith(deps, opts),
    runJob: (id, main) => runJobWith(deps, id, main)
  };
}

const real = createJobs();

export const jobs: JobsApi = {
  submitJob: real.submitJob,
  watchJob: real.watchJob,
  cancelJob: real.cancelJob,
  readJob: real.readJob,
  listJobs: real.listJobs
};
export const submitJob: JobsApi['submitJob'] = real.submitJob;
export const watchJob: JobsApi['watchJob'] = real.watchJob;
export const cancelJob: JobsApi['cancelJob'] = real.cancelJob;
export const readJob: JobsApi['readJob'] = real.readJob;
export const listJobs: JobsApi['listJobs'] = real.listJobs;
export const runJob: (id: string, main: InlineMain) => Promise<number> = real.runJob;
