export interface GateOptions {
  label: string;
  holds?: string[];
}

export const ENV = {
  grant: 'CHREODE_GRANT',
  telemetry: 'CHREODE_TELEMETRY',
  schedulerDir: 'CHREODE_SCHEDULER_DIR',
  lockPath: 'CHREODE_LOCK_PATH',
  noScheduler: 'CHREODE_NO_SCHEDULER',
  job: 'CHREODE_JOB'
} as const;
