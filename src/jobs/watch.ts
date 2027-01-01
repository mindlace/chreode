import path from 'node:path';
import type { JobRecord, WatchOptions } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';
import { isFinal, jobDir, readJob } from './store.js';
import { touchWatched, WATCH_TOUCH_MS } from './wanted.js';

export const WATCH_POLL_MS = 250;
export const CANCEL_WAIT_MS = 10_000;

function noSuchJob(id: string): Error {
  return new Error(`no such job: ${id}`);
}

/** Copies the bytes of output.log from `offset` to `out`; returns the new offset. */
function copyOutput(deps: JobsDeps, id: string, offset: number, out: WatchOptions['out']): number {
  const file = path.join(jobDir(deps, id), 'output.log');
  let size: number;
  try {
    size = deps.fs.statSync(file).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return offset;
    throw err;
  }
  if (size <= offset) return offset;
  const buffer = Buffer.alloc(size - offset);
  const fd = deps.fs.openSync(file, 'r');
  let read: number;
  try {
    read = deps.fs.readSync(fd, buffer, 0, buffer.length, offset);
  } finally {
    deps.fs.closeSync(fd);
  }
  if (read > 0) out.write(buffer.subarray(0, read));
  return offset + read;
}

export async function watchJob(deps: JobsDeps, id: string, opts: WatchOptions): Promise<JobRecord> {
  const start = deps.now();
  let offset = 0;
  let touchedAt: number | null = null;
  for (;;) {
    const job = readJob(deps, id);
    if (!job) throw noSuchJob(id);
    if (opts.signal?.aborted) return job;
    if (!isFinal(job.state) && (touchedAt === null || deps.now() - touchedAt >= WATCH_TOUCH_MS)) {
      touchedAt = deps.now();
      touchWatched(deps, id);
    }
    offset = copyOutput(deps, id, offset, opts.out);
    if (isFinal(job.state)) return job;
    if (opts.waitMs !== null && deps.now() >= start + opts.waitMs) return job;
    await deps.sleep(WATCH_POLL_MS);
  }
}

/** Adds the reason to the job's output. Never fails a cancel. */
function sayWhy(deps: JobsDeps, id: string, why: string): void {
  try {
    deps.fs.writeFileSync(path.join(jobDir(deps, id), 'output.log'), cancelledLine(why) + '\n', {
      flag: 'a'
    });
  } catch {
    // the job ends all the same
  }
}

export function cancelledLine(why: string): string {
  return `[chreode] cancelled: ${why}`;
}

/** Ends the job and waits up to CANCEL_WAIT_MS for it; `why` goes into the job's output. */
export async function cancelJob(deps: JobsDeps, id: string, why?: string): Promise<JobRecord> {
  let job = readJob(deps, id);
  if (!job) throw noSuchJob(id);
  const start = deps.now();
  let signalled = false;
  for (;;) {
    if (isFinal(job.state)) return job;
    if (!signalled && job.runnerPid !== null) {
      signalled = true;
      try {
        deps.kill(job.runnerPid, 'SIGTERM');
        if (why !== undefined) sayWhy(deps, id, why);
      } catch (err) {
        // ESRCH: the runner is gone; the watch carries on and the job will read lost.
        // Anything else means nothing was signalled and nothing will cancel the job.
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ESRCH') {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `could not signal the runner of job ${id} (pid ${job.runnerPid}): ${reason}`,
            { cause: err }
          );
        }
      }
    }
    if (deps.now() >= start + CANCEL_WAIT_MS) return job;
    await deps.sleep(WATCH_POLL_MS);
    job = readJob(deps, id);
    if (!job) throw noSuchJob(id);
  }
}
