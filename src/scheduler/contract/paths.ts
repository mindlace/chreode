export interface SchedulerPaths {
  dir: string;
  socket: string;
  logDir: string;
  telemetryDir: string;
  jobsDir: string;
  policyFile: string;
  daemonLog: string;
  leaderLock: string;
  schedulerEnabled: boolean;
}

export const IDLE_EXIT_MS = 60_000;
export const HOLDER_CHECK_MS = 2_000;
export const STALL_MS = 30_000;

export interface PolicyFile {
  policy?: string;
  params?: Record<string, number>;
}
