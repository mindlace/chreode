import path from 'node:path';
import type { JobRecord, JobState } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';

/** How long a job may read queued before it is lost: a runner writes running as its first act. */
export const QUEUED_LIMIT_MS = 5 * 60_000;
/** How far two readings of one process's start time may differ. */
export const START_SLACK_MS = 5_000;

/** Eight hex characters. Any other id names no job and is never joined onto jobsDir. */
function isJobId(id: string): boolean {
  return /^[0-9a-f]{8}$/.test(id);
}

export function jobDir(deps: JobsDeps, id: string): string {
  return path.join(deps.paths().jobsDir, id);
}

export function isFinal(state: JobState): boolean {
  return state === 'passed' || state === 'failed' || state === 'cancelled' || state === 'lost';
}

export function isActive(job: JobRecord): boolean {
  return job.state === 'queued' || job.state === 'running';
}

export function writeRecord(deps: JobsDeps, record: JobRecord): void {
  const file = path.join(jobDir(deps, record.id), 'job.json');
  const tmp = `${file}.tmp`;
  deps.fs.writeFileSync(tmp, JSON.stringify(record));
  deps.fs.renameSync(tmp, file);
}

/** The file as written, nothing derived. Null when it is missing or does not parse. */
export function readStored(deps: JobsDeps, id: string): JobRecord | null {
  if (!isJobId(id)) return null;
  try {
    const text = deps.fs.readFileSync(path.join(jobDir(deps, id), 'job.json'), 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    // A job's id is the name of its directory; a record that says otherwise is not a record.
    if ((parsed as { id?: unknown }).id !== id) return null;
    return parsed as JobRecord;
  } catch {
    return null;
  }
}

/** A file in the job directory that holds one decimal number; null when it holds none. */
export function readNumberFile(deps: JobsDeps, id: string, name: string): number | null {
  try {
    const text = deps.fs.readFileSync(path.join(jobDir(deps, id), name), 'utf8').trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

/**
 * Per store (deps object), per `<id> <pid>`: whether runner.start and startOf agreed. Set only
 * once both times were read, so startOf runs once per job and pid for the life of the process.
 */
const startsAgreed = new WeakMap<JobsDeps, Map<string, boolean>>();

/** Case 2 of lost jobs: false when the live pid did not start when the runner did. */
function startAgrees(deps: JobsDeps, id: string, pid: number): boolean {
  let memo = startsAgreed.get(deps);
  if (!memo) startsAgreed.set(deps, (memo = new Map()));
  const key = `${id} ${pid}`;
  const known = memo.get(key);
  if (known !== undefined) return known;
  const written = readNumberFile(deps, id, 'runner.start');
  if (written === null) return true;
  const actual = deps.startOf(pid);
  if (actual === null) return true;
  const agreed = Math.abs(actual - written) <= START_SLACK_MS;
  memo.set(key, agreed);
  return agreed;
}

export function readJob(deps: JobsDeps, id: string): JobRecord | null {
  const stored = readStored(deps, id);
  if (!stored) return null;
  const job: JobRecord = {
    ...stored,
    runnerPid: stored.runnerPid ?? readNumberFile(deps, id, 'runner.pid')
  };
  if (!isActive(job)) return job;
  if (job.runnerPid !== null && !deps.pidAlive(job.runnerPid)) {
    // Case 1. The runner may have written its final record and exited since the first read.
    const again = readStored(deps, id);
    if (!again) return null;
    if (!isActive(again)) return { ...again, runnerPid: again.runnerPid ?? job.runnerPid };
    job.state = 'lost';
  } else if (job.runnerPid !== null && !startAgrees(deps, id, job.runnerPid)) {
    // Case 2: the pid now belongs to another process.
    job.state = 'lost';
  } else if (job.state === 'queued' && deps.now() - job.createdAt > QUEUED_LIMIT_MS) {
    // Case 3: no runner will ever take this job.
    job.state = 'lost';
  }
  return job;
}

export function listJobs(
  deps: JobsDeps,
  opts: { cwd?: string; active?: boolean } = {}
): JobRecord[] {
  let names: string[];
  try {
    names = deps.fs.readdirSync(deps.paths().jobsDir) as string[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: JobRecord[] = [];
  for (const name of names) {
    const job = readJob(deps, name);
    if (!job) continue;
    if (opts.cwd !== undefined && job.cwd !== opts.cwd) continue;
    if (opts.active && !isActive(job)) continue;
    out.push(job);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
