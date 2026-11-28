import path from 'node:path';
import { repoConfigLoader } from '../config/repo.js';
import type { ResolvedConfig } from '../config/types.js';
import { watchToEnd } from '../jobs/commands.js';
import { jobs } from '../jobs/index.js';
import { defaultExec, type Exec } from '../run/exec.js';
import {
  ENV,
  JobRefused,
  parseDuration,
  schedulerPaths,
  type CommandFn,
  type JobFlags,
  type JobKind,
  type JobRecord,
  type JobSpec,
  type JobsApi,
  type RunContext,
  type WatchIo
} from '../scheduler/contract/index.js';
import { resolveSignoffOptions, type SignoffFlags } from './flags.js';
import { runSignoffReport } from './run.js';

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

export function jobArgv(
  kind: JobKind,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string
): string[] {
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
    if (kind !== 'run' && arg === '--config' && i + 1 < head.length) {
      kept.push(arg, path.resolve(cwd, head[++i]));
      continue;
    }
    if (kind !== 'run' && arg.startsWith('--config=')) {
      kept.push(`--config=${path.resolve(cwd, arg.slice('--config='.length))}`);
      continue;
    }
    kept.push(arg);
  }
  if (kind === 'signoff') {
    for (const [key, flag] of SIGNOFF_ENV_FLAGS) {
      if (env[key] === '1' && !kept.includes(flag)) kept.push(flag);
    }
  }
  return [...kept, ...tail];
}

const say = (deps: CommandDeps, line: string): void => {
  deps.io.stderr.write(`[chreode] ${line}\n`);
};

export async function submitAndWatch(
  kind: JobKind,
  flags: JobFlags,
  deps: CommandDeps
): Promise<number | 'inline'> {
  let waitMs: number | null = null;
  if (flags.wait !== undefined) {
    try {
      waitMs = parseDuration(flags.wait);
    } catch (err) {
      say(deps, (err as Error).message);
      return 1;
    }
  }

  let submitted: { job: JobRecord; joined: boolean };
  try {
    const spec: JobSpec = {
      kind,
      cwd: kind === 'run' ? deps.cwd() : deps.exec('git', ['rev-parse', '--show-toplevel']).trim(),
      argv: jobArgv(kind, deps.argv, deps.env, deps.cwd()),
      head: kind === 'run' ? null : deps.exec('git', ['rev-parse', 'HEAD']).trim(),
      env: deps.env
    };
    submitted = await deps.jobs.submitJob(spec);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof JobRefused) {
      say(deps, message);
      return 1;
    }
    say(deps, `could not create a job (${message}); running in this process instead`);
    return 'inline';
  }

  const { job, joined } = submitted;
  say(
    deps,
    joined
      ? `joined job ${job.id}, already ${job.state}`
      : `job ${job.id} submitted; its output is kept, and \`npx chreode wait ${job.id}\` prints it again`
  );
  return deps.watchToEnd(
    job.id,
    { waitMs, json: flags.json === true ? 'report' : null },
    deps.io,
    deps.jobs
  );
}

export const signoffCommand: CommandFn<SignoffFlags, SignoffCommandDeps> = async (
  flags,
  ctx,
  deps
) => {
  const d: SignoffCommandDeps = { ...commandDeps(deps), runSignoffReport, ...deps };
  if (!runsInline(flags, ctx, d.env)) {
    const outcome = await submitAndWatch('signoff', flags, d);
    if (outcome !== 'inline') return outcome;
  }
  const report = await d.runSignoffReport(
    d.loadConfig(flags.config),
    resolveSignoffOptions(flags, d.env),
    {},
    ctx ?? undefined
  );
  if (flags.json === true && ctx === null) d.io.stdout.write(JSON.stringify(report) + '\n');
  return report.exitCode;
};
