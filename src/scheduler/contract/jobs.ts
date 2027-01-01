import type { StepResult } from './steps.js';

export type JobKind = 'signoff' | 'check' | 'run';
export type JobState = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'lost';

export interface JobRecord {
  id: string;
  kind: JobKind;
  cwd: string;
  argv: string[];
  head: string | null;
  state: JobState;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  runnerPid: number | null;
  waitingFor: string | null;
  steps: StepResult[];
  /**
   * The commit under test once the job has settled on one, which a merge of the base branch makes
   * differ from `head`; null before that. Absent in a record an older chreode wrote.
   */
  testing?: string | null;
}

export interface JobSpec {
  kind: JobKind;
  cwd: string;
  argv: string[];
  head: string | null;
  env: NodeJS.ProcessEnv;
}

export interface WatchOptions {
  waitMs: number | null;
  out: NodeJS.WritableStream;
  signal?: AbortSignal;
}

export interface RunContext {
  signal: AbortSignal;
  onWait(text: string | null): void;
  onStep(result: StepResult): void;
  /** Ends the job as `chreode cancel` does, and says why in its output. */
  cancel(why: string): void;
  /** The commit under test: while it is set, the job is cancelled when HEAD leaves it. */
  testing(head: string | null): void;
}

export interface WatchIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  stdinIsTerminal: boolean;
  onSigint(fn: () => void): () => void;
}

export type InlineMain = (
  argv: string[],
  env: NodeJS.ProcessEnv,
  ctx: RunContext
) => Promise<number>;

export interface JobsApi {
  submitJob(spec: JobSpec): Promise<{ job: JobRecord; joined: boolean }>;
  watchJob(id: string, opts: WatchOptions): Promise<JobRecord>;
  cancelJob(id: string): Promise<JobRecord>;
  readJob(id: string): JobRecord | null;
  listJobs(opts?: { cwd?: string; active?: boolean }): JobRecord[];
}

export class JobRefused extends Error {}

export const EXIT_PENDING = 75;
export const JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;
