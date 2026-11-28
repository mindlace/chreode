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

export function defaultJobsDeps(): JobsDeps {
  return {
    paths: () => schedulerPaths(process.env),
    fs: nodeFs,
    spawnRunner: defaultSpawnRunner,
    lock: (path) => fileLock({ label: 'jobs', lockPath: path }),
    pidAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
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
