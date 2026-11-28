import path from 'node:path';
import type { JobRecord, JobState } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';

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
  try {
    const text = deps.fs.readFileSync(path.join(jobDir(deps, id), 'job.json'), 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as JobRecord;
  } catch {
    return null;
  }
}

function readPidFile(deps: JobsDeps, id: string): number | null {
  try {
    const text = deps.fs.readFileSync(path.join(jobDir(deps, id), 'runner.pid'), 'utf8').trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

export function readJob(deps: JobsDeps, id: string): JobRecord | null {
  const stored = readStored(deps, id);
  if (!stored) return null;
  const job: JobRecord = { ...stored, runnerPid: stored.runnerPid ?? readPidFile(deps, id) };
  if (isActive(job) && job.runnerPid !== null && !deps.pidAlive(job.runnerPid)) {
    // The runner may have written its final record and exited since the first read.
    const again = readStored(deps, id);
    if (!again) return null;
    if (!isActive(again)) return { ...again, runnerPid: again.runnerPid ?? job.runnerPid };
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
