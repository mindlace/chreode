import { EXIT_PENDING } from '../scheduler/contract/index.js';
import type {
  CommandFn,
  JobRecord,
  JobsApi,
  RunReport,
  WaitFlags,
  WatchIo
} from '../scheduler/contract/index.js';
import { jobs } from './index.js';

const FINAL_STATES: readonly JobRecord['state'][] = ['passed', 'failed', 'cancelled', 'lost'];

export function exitCodeFor(job: JobRecord): number {
  switch (job.state) {
    case 'passed':
    case 'failed':
      return job.exitCode ?? 1;
    case 'cancelled':
      return 130;
    case 'lost':
      return 1;
    default:
      return EXIT_PENDING;
  }
}

export function pendingMessage(job: JobRecord): string {
  const waiting = job.waitingFor === null ? '' : `: ${job.waitingFor}`;
  return (
    `[chreode] job ${job.id} (${job.kind}) is still ${job.state}${waiting}\n` +
    `[chreode] to keep waiting: npx chreode wait ${job.id}`
  );
}

export function lostMessage(job: JobRecord): string {
  return `[chreode] job ${job.id} was lost: its runner is gone. Its output so far is above.`;
}

export function reportOf(job: JobRecord): RunReport {
  return { exitCode: exitCodeFor(job), steps: job.steps };
}

export async function watchToEnd(
  id: string,
  opts: { waitMs: number | null; json: 'record' | 'report' | null },
  io: WatchIo,
  api: JobsApi = jobs
): Promise<number> {
  const watchOpts = { waitMs: opts.waitMs, out: opts.json === null ? io.stdout : io.stderr };
  let job: JobRecord;
  if (io.stdinIsTerminal) {
    let off: () => void = () => {};
    const interrupted = new Promise<null>((resolve) => {
      off = io.onSigint(() => resolve(null));
    });
    try {
      const first = await Promise.race([api.watchJob(id, watchOpts), interrupted]);
      if (first === null) {
        await api.cancelJob(id);
        return 130;
      }
      job = first;
    } finally {
      off();
    }
  } else {
    job = await api.watchJob(id, watchOpts);
  }

  const final = FINAL_STATES.includes(job.state);
  if (!final) io.stderr.write(pendingMessage(job) + '\n');
  if (job.state === 'lost') io.stderr.write(lostMessage(job) + '\n');
  if (final && opts.json === 'record') io.stdout.write(JSON.stringify(job) + '\n');
  if (final && opts.json === 'report') io.stdout.write(JSON.stringify(reportOf(job)) + '\n');
  return exitCodeFor(job);
}

export const waitCommand: CommandFn<WaitFlags> = () => {
  throw new Error('not implemented: waitCommand');
};

export const cancelCommand: CommandFn<{ job: string }> = () => {
  throw new Error('not implemented: cancelCommand');
};

export const jobsCommand: CommandFn<{ all?: boolean; json?: boolean }> = () => {
  throw new Error('not implemented: jobsCommand');
};
