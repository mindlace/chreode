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
  job: 'CHREODE_JOB',
  cores: 'CHREODE_CORES'
} as const;

/** The allowance of a unit that no policy gave one: 80% of the machine, and at least 1. */
export function defaultCores(available: number): number {
  return Math.max(1, Math.floor(0.8 * available));
}

/**
 * A command's environment under a grant: `added`, the grant's variables, over `base`. A grant
 * of its own replaces any allowance in `base`, also when it has none; an inherited grant adds
 * nothing, and the command keeps what it inherited.
 */
export function underGrant(
  base: NodeJS.ProcessEnv,
  added: Record<string, string>
): NodeJS.ProcessEnv {
  const env = { ...base };
  if (added[ENV.grant] !== undefined) delete env[ENV.cores];
  return { ...env, ...added };
}
