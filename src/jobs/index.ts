import type {
  InlineMain,
  JobRecord,
  JobSpec,
  JobsApi,
  WatchOptions
} from '../scheduler/contract/index.js';

export function submitJob(_spec: JobSpec): Promise<{ job: JobRecord; joined: boolean }> {
  throw new Error('not implemented: submitJob');
}

export function watchJob(_id: string, _opts: WatchOptions): Promise<JobRecord> {
  throw new Error('not implemented: watchJob');
}

export function cancelJob(_id: string): Promise<JobRecord> {
  throw new Error('not implemented: cancelJob');
}

export function readJob(_id: string): JobRecord | null {
  throw new Error('not implemented: readJob');
}

export function listJobs(_opts?: { cwd?: string; active?: boolean }): JobRecord[] {
  throw new Error('not implemented: listJobs');
}

export function runJob(_id: string, _main: InlineMain): Promise<number> {
  throw new Error('not implemented: runJob');
}

export const jobs: JobsApi = { submitJob, watchJob, cancelJob, readJob, listJobs };
