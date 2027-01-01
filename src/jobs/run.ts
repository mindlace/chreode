import path from 'node:path';
import type { InlineMain, JobRecord, RunContext } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';
import { wantedCheck, WANTED_POLL_MS } from './wanted.js';
import { cancelledLine } from './watch.js';
import { jobDir, QUEUED_LIMIT_MS, readStored, writeRecord } from './store.js';

/** The arguments the job runner gives the CLI's entry function for this job. */
export function runnerArgs(job: JobRecord): string[] {
  if (job.kind !== 'run') return ['node', 'chreode', job.kind, ...job.argv, '--no-detach'];
  const split = job.argv.indexOf('--');
  if (split < 0) return ['node', 'chreode', 'run', ...job.argv, '--no-detach'];
  return [
    'node',
    'chreode',
    'run',
    ...job.argv.slice(0, split),
    '--no-detach',
    ...job.argv.slice(split)
  ];
}

/** The body of the detached job runner: does the job's work through `main` and records the result. */
export async function runJob(deps: JobsDeps, id: string, main: InlineMain): Promise<number> {
  const controller = new AbortController();
  let cancelled = false;
  let stopPolling = (): void => {};
  const unlisten = deps.onSigterm(() => {
    cancelled = true;
    controller.abort();
  });
  try {
    const stored = readStored(deps, id);
    if (!stored) {
      console.error(`[chreode] job ${id} not found`);
      return 1;
    }
    if (stored.state === 'queued' && deps.now() - stored.createdAt > QUEUED_LIMIT_MS) {
      console.error(
        `[chreode] job ${id} waited too long for its runner and was given up as lost; not running it`
      );
      return 1;
    }
    let job: JobRecord = stored;
    try {
      const started = deps.startOf(process.pid);
      if (started !== null) {
        deps.fs.writeFileSync(path.join(jobDir(deps, id), 'runner.start'), String(started));
      }
    } catch {
      // a runner without a start time still runs the job; readers then skip the check
    }
    let finished = false;
    const update = (change: Partial<JobRecord>): void => {
      if (finished) return;
      job = { ...job, ...change };
      writeRecord(deps, job);
    };
    update({ state: 'running', startedAt: deps.now(), runnerPid: process.pid });

    const cancel = (why: string): void => {
      if (cancelled || finished) return;
      console.error(cancelledLine(why));
      // At once, so that no grant can start work before the signal comes round; then the signal
      // `chreode cancel` sends, which every running step passes on to its process group.
      cancelled = true;
      controller.abort();
      deps.kill(process.pid, 'SIGTERM');
    };
    const wanted = wantedCheck(deps, job, () => job.waitingFor !== null, cancel);
    stopPolling = deps.every(WANTED_POLL_MS, () => {
      if (!cancelled && !finished) wanted.poll();
    });

    const ctx: RunContext = {
      signal: controller.signal,
      onWait: (text) => update({ waitingFor: text }),
      onStep: (result) => update({ steps: [...job.steps, result] }),
      cancel,
      testing: (head) => {
        wanted.testing(head);
        // Kept when the testing ends, so that the same request still finds this job.
        if (head !== null) update({ testing: head });
      }
    };

    let code: number;
    let rejected = false;
    try {
      code = await main(runnerArgs(job), process.env, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(message.startsWith('[chreode]') ? message : `[chreode] ${message}`);
      code = 1;
      rejected = true;
    }

    let state: 'passed' | 'failed' | 'cancelled';
    if (cancelled) {
      if (!rejected && code === 0) state = 'passed';
      else {
        state = 'cancelled';
        code = 130;
      }
    } else {
      state = code === 0 ? 'passed' : 'failed';
    }
    update({ state, exitCode: code, finishedAt: deps.now(), waitingFor: null });
    finished = true;
    return code;
  } finally {
    stopPolling();
    unlisten();
  }
}
