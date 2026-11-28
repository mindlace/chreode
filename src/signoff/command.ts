import { repoConfigLoader } from '../config/repo.js';
import type { CommandFn } from '../scheduler/contract/index.js';
import { resolveSignoffOptions, type SignoffFlags } from './flags.js';
import { runSignoff } from './run.js';

export interface CommandDeps {
  env: NodeJS.ProcessEnv;
}

export const signoffCommand: CommandFn<SignoffFlags, CommandDeps> = async (flags, _ctx, deps) =>
  runSignoff(
    repoConfigLoader(flags.config),
    resolveSignoffOptions(flags, deps?.env ?? process.env)
  );
