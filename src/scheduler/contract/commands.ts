import type { RunContext } from './jobs.js';

export type CommandFn<Flags, Deps = Record<string, never>> = (
  flags: Flags,
  ctx: RunContext | null,
  deps?: Partial<Deps>
) => Promise<number>;

export interface JobFlags {
  wait?: string;
  detach?: boolean;
  json?: boolean;
}

export interface CheckFlags extends JobFlags {
  base?: string;
  full?: boolean;
  skip?: string[];
  allowStderr?: boolean;
  config?: string;
}

export interface RunFlags extends JobFlags {
  label?: string;
  holds?: string[];
  command: string[];
}

export interface WaitFlags {
  job: string;
  wait?: string;
  json?: boolean;
}

export interface ReportFlags {
  since?: string;
  json?: boolean;
}

export interface ReplayFlags {
  policy: string;
  params?: string;
  since?: string;
}
