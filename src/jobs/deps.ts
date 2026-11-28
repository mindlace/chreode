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
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  newId: () => string;
}
