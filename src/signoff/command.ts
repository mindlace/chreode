import { repoConfigLoader } from '../config/repo.js';
import type { ResolvedConfig } from '../config/types.js';
import { watchToEnd } from '../jobs/commands.js';
import { jobs } from '../jobs/index.js';
import { defaultExec, type Exec } from '../run/exec.js';
import {
  ENV,
  schedulerPaths,
  type CommandFn,
  type JobFlags,
  type JobKind,
  type JobsApi,
  type RunContext,
  type WatchIo
} from '../scheduler/contract/index.js';
import { resolveSignoffOptions, type SignoffFlags } from './flags.js';
import { runSignoff, type runSignoffReport } from './run.js';

export interface CommandDeps {
  jobs: JobsApi;
  watchToEnd: typeof watchToEnd;
  io: WatchIo;
  env: NodeJS.ProcessEnv;
  exec: Exec;
  argv: string[];
  cwd: () => string;
  loadConfig: (configFlag: string | undefined) => () => Promise<ResolvedConfig>;
}

export interface SignoffCommandDeps extends CommandDeps {
  runSignoffReport: typeof runSignoffReport;
}

export function commandDeps(overrides: Partial<CommandDeps> = {}): CommandDeps {
  return {
    jobs,
    watchToEnd,
    io: {
      stdout: process.stdout,
      stderr: process.stderr,
      stdinIsTerminal: process.stdin.isTTY === true,
      onSigint: (fn) => {
        process.on('SIGINT', fn);
        return () => {
          process.off('SIGINT', fn);
        };
      }
    },
    env: process.env,
    exec: defaultExec,
    argv: process.argv.slice(3),
    cwd: process.cwd,
    loadConfig: repoConfigLoader,
    ...overrides
  };
}

export function runsInline(
  flags: JobFlags,
  ctx: RunContext | null,
  env: NodeJS.ProcessEnv
): boolean {
  if (ctx !== null || flags.detach === false) return true;
  const grant = env[ENV.grant];
  if (grant !== undefined && grant !== '') return true;
  return !schedulerPaths(env).schedulerEnabled;
}

const SIGNOFF_ENV_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ['CHREODE_FULL', '--full'],
  ['CHREODE_NO_MERGE', '--no-merge'],
  ['CHREODE_NO_PUSH', '--no-push'],
  ['CHREODE_ALLOW_STDERR', '--allow-stderr']
];

export function jobArgv(kind: JobKind, argv: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const dashes = argv.indexOf('--');
  const head = dashes === -1 ? argv : argv.slice(0, dashes);
  const tail = dashes === -1 ? [] : argv.slice(dashes);
  const kept: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const arg = head[i];
    if (arg === '--no-detach' || arg === '--json') continue;
    if (arg === '--wait') {
      i++;
      continue;
    }
    if (arg.startsWith('--wait=')) continue;
    kept.push(arg);
  }
  if (kind === 'signoff') {
    for (const [key, flag] of SIGNOFF_ENV_FLAGS) {
      if (env[key] === '1' && !kept.includes(flag)) kept.push(flag);
    }
  }
  return [...kept, ...tail];
}

export const signoffCommand: CommandFn<SignoffFlags, CommandDeps> = async (flags, _ctx, deps) =>
  runSignoff(
    repoConfigLoader(flags.config),
    resolveSignoffOptions(flags, deps?.env ?? process.env)
  );
