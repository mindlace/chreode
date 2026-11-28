import path from 'node:path';
import { JOB_RETENTION_MS, JobRefused } from '../scheduler/contract/index.js';
import type { JobRecord, JobSpec } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';
import { jobDir, listJobs, writeRecord } from './store.js';

const sameArgv = (a: string[], b: string[]) =>
  a.length === b.length && a.every((s, i) => s === b[i]);

/** Step 3: housekeeping, never fails a submission. */
function sweepExpired(deps: JobsDeps): void {
  const cutoff = deps.now() - JOB_RETENTION_MS;
  for (const job of listJobs(deps)) {
    const expired =
      job.finishedAt !== null
        ? job.finishedAt < cutoff
        : job.state === 'lost' && job.createdAt < cutoff;
    if (!expired) continue;
    try {
      deps.fs.rmSync(jobDir(deps, job.id), { recursive: true, force: true });
    } catch {
      // housekeeping: a directory that cannot be removed stays, and the submission carries on
    }
  }
}

/** Step 7: the directory, the record, output.log and the runner. Returns the job record, with its runnerPid. */
function startJob(
  deps: JobsDeps,
  spec: JobSpec,
  created: { id: string | null; pid: number | null }
): JobRecord & { runnerPid: number } {
  let id: string;
  for (;;) {
    id = deps.newId();
    try {
      deps.fs.mkdirSync(jobDir(deps, id), { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  created.id = id;
  const job: JobRecord = {
    id,
    kind: spec.kind,
    cwd: spec.cwd,
    argv: spec.argv,
    head: spec.head,
    state: 'queued',
    createdAt: deps.now(),
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    runnerPid: null,
    waitingFor: null,
    steps: []
  };
  writeRecord(deps, job);
  const fd = deps.fs.openSync(path.join(jobDir(deps, id), 'output.log'), 'a');
  let pid: number;
  try {
    pid = deps.spawnRunner(id, spec, fd);
    created.pid = pid;
  } catch (err) {
    try {
      deps.fs.closeSync(fd);
    } catch {
      // the spawn error is the one reported
    }
    throw err;
  }
  deps.fs.closeSync(fd);
  return { ...job, runnerPid: pid };
}

export async function submitJob(
  deps: JobsDeps,
  spec: JobSpec
): Promise<{ job: JobRecord; joined: boolean }> {
  const { jobsDir } = deps.paths();
  deps.fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(jobsDir, 'submit');
  let release: () => Promise<void>;
  try {
    release = await deps.lock(lockPath).acquire();
  } catch (err) {
    throw new Error(`could not take the job store's lock (${lockPath})`, { cause: err });
  }
  const created: { id: string | null; pid: number | null } = { id: null, pid: null };
  let released = false;
  const releaseOnce = async () => {
    if (released) return;
    released = true;
    await release();
  };
  try {
    sweepExpired(deps);
    const active = listJobs(deps, { active: true });
    if (spec.kind !== 'run') {
      const gated = active.filter((j) => j.kind !== 'run');
      const same = gated.find(
        (j) =>
          j.kind === spec.kind &&
          j.cwd === spec.cwd &&
          j.head === spec.head &&
          sameArgv(j.argv, spec.argv)
      );
      if (same) {
        await releaseOnce();
        return { job: same, joined: true };
      }
      const other = gated.find((j) => j.cwd === spec.cwd);
      if (other) {
        await releaseOnce();
        throw new JobRefused(
          `job ${other.id} (${other.kind}) is already active in this worktree; wait for it with: npx chreode wait ${other.id}`
        );
      }
    }
    const job = startJob(deps, spec, created);
    deps.fs.writeFileSync(path.join(jobDir(deps, job.id), 'runner.pid'), String(job.runnerPid));
    await releaseOnce();
    return { job, joined: false };
  } catch (err) {
    if (err instanceof JobRefused) throw err;
    if (created.pid !== null) {
      try {
        deps.kill(created.pid, 'SIGKILL');
      } catch {
        // the first error is the one reported
      }
    }
    if (created.id !== null) {
      try {
        deps.fs.rmSync(jobDir(deps, created.id), { recursive: true, force: true });
      } catch {
        // the first error is the one reported
      }
    }
    try {
      await releaseOnce();
    } catch {
      // the first error is the one reported
    }
    throw err;
  }
}
