import type { MachineLock } from '../lock/machine-lock.js';
import type { JobSpec, SchedulerPaths } from '../scheduler/contract/index.js';

export interface JobsDeps {
  paths: () => SchedulerPaths;
  fs: Pick<
    typeof import('node:fs'),
    | 'mkdirSync'
    | 'readFileSync'
    | 'writeFileSync'
    | 'renameSync'
    | 'readdirSync'
    | 'rmSync'
    | 'openSync'
    | 'closeSync'
    | 'statSync'
    | 'readSync'
  >;
  spawnRunner: (id: string, spec: JobSpec, outputFd: number) => number;
  lock: (path: string) => MachineLock;
  pidAlive: (pid: number) => boolean;
  startOf: (pid: number) => number | null;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  onSigterm: (fn: () => void) => () => void;
  /** Runs git in `cwd` and returns its output; throws when git fails. */
  git: (cwd: string, args: readonly string[]) => string;
  /** Calls `fn` every `ms` until the returned function is called; never keeps the process alive. */
  every: (ms: number, fn: () => void) => () => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  newId: () => string;
}
