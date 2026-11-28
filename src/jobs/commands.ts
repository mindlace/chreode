import { defaultExec } from '../run/exec.js';
import { EXIT_PENDING, parseDuration } from '../scheduler/contract/index.js';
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
  const controller = new AbortController();
  const watchOpts = {
    waitMs: opts.waitMs,
    out: opts.json === null ? io.stdout : io.stderr,
    signal: controller.signal
  };
  let job: JobRecord;
  if (io.stdinIsTerminal) {
    let off: () => void = () => {};
    const interrupted = new Promise<null>((resolve) => {
      off = io.onSigint(() => resolve(null));
    });
    try {
      const watch = api.watchJob(id, watchOpts);
      // A watch no longer waited for can still reject; that must never go unhandled.
      watch.catch(() => {});
      const first = await Promise.race([watch, interrupted]);
      if (first === null) {
        try {
          await api.cancelJob(id);
        } catch (error) {
          io.stderr.write(`[chreode] ${(error as Error).message}\n`);
          controller.abort();
          return 1;
        }
        controller.abort();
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

export interface JobCommandDeps {
  api: JobsApi;
  io: WatchIo;
  cwd: () => string;
  root: (dir: string) => string | null;
  now: () => number;
}

export function processIo(): WatchIo {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdinIsTerminal: process.stdin.isTTY === true,
    onSigint(fn) {
      process.on('SIGINT', fn);
      return () => {
        process.off('SIGINT', fn);
      };
    }
  };
}

export function formatAge(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function defaultJobCommandDeps(): JobCommandDeps {
  return {
    api: jobs,
    io: processIo(),
    cwd: process.cwd,
    root: (dir) => {
      try {
        return defaultExec('git', ['-C', dir, 'rev-parse', '--show-toplevel']).trim();
      } catch {
        return null;
      }
    },
    now: Date.now
  };
}

export const waitCommand: CommandFn<WaitFlags, JobCommandDeps> = async (flags, _ctx, deps) => {
  const { api, io } = { ...defaultJobCommandDeps(), ...deps };
  let waitMs: number | null = null;
  if (flags.wait !== undefined) {
    try {
      waitMs = parseDuration(flags.wait);
    } catch (error) {
      io.stderr.write(`[chreode] ${(error as Error).message}\n`);
      return 1;
    }
  }
  if (api.readJob(flags.job) === null) {
    io.stderr.write(`[chreode] no such job: ${flags.job}\n`);
    return 1;
  }
  return watchToEnd(flags.job, { waitMs, json: flags.json ? 'record' : null }, io, api);
};

export const cancelCommand: CommandFn<{ job: string }, JobCommandDeps> = async (
  flags,
  _ctx,
  deps
) => {
  const { api, io } = { ...defaultJobCommandDeps(), ...deps };
  if (api.readJob(flags.job) === null) {
    io.stderr.write(`[chreode] no such job: ${flags.job}\n`);
    return 1;
  }
  let record: JobRecord;
  try {
    record = await api.cancelJob(flags.job);
  } catch (error) {
    io.stderr.write(`[chreode] ${(error as Error).message}\n`);
    return 1;
  }
  io.stdout.write(`[chreode] job ${record.id} is ${record.state}\n`);
  return 0;
};

export const jobsCommand: CommandFn<{ all?: boolean; json?: boolean }, JobCommandDeps> = async (
  flags,
  _ctx,
  deps
) => {
  const { api, io, cwd, root, now } = { ...defaultJobCommandDeps(), ...deps };
  let list: JobRecord[];
  if (flags.all) {
    list = api.listJobs();
  } else {
    const here = cwd();
    const tree = root(here);
    list = api
      .listJobs({ active: true })
      .filter((j) => (tree === null ? j.cwd === here : root(j.cwd) === tree));
  }
  if (flags.json) {
    io.stdout.write(JSON.stringify(list) + '\n');
  } else if (list.length === 0) {
    io.stdout.write('no jobs\n');
  } else {
    for (const j of list) {
      const last = j.steps[j.steps.length - 1];
      const tail = j.waitingFor ?? last?.label ?? null;
      const fields = [j.id, j.kind, j.state, formatAge(now() - j.createdAt)];
      if (tail !== null) fields.push(tail);
      io.stdout.write(fields.join('  ') + '\n');
    }
  }
  return 0;
};
