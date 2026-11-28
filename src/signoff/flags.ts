import type { JobFlags } from '../scheduler/contract/commands.js';
import type { SignoffOptions } from './run.js';

export interface SignoffFlags extends JobFlags {
  full?: boolean;
  dryRun?: boolean;
  merge?: boolean;
  push?: boolean;
  allowStderr?: boolean;
  base?: string;
  skip?: string[];
  config?: string;
}

/** Each flag also has an env form, for harnesses that forbid flags after `--`. */
export function resolveSignoffOptions(flags: SignoffFlags, env: NodeJS.ProcessEnv): SignoffOptions {
  const on = (key: string) => env[key] === '1';
  return {
    full: flags.full === true || on('CHREODE_FULL'),
    dryRun: flags.dryRun === true,
    noMerge: flags.merge === false || on('CHREODE_NO_MERGE'),
    noPush: flags.push === false || on('CHREODE_NO_PUSH'),
    allowStderr: flags.allowStderr === true || on('CHREODE_ALLOW_STDERR'),
    base: flags.base ?? null,
    skip: flags.skip ?? []
  };
}
