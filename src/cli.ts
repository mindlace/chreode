#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { runBurnIn } from './burn-in/run.js';
import { checkCommand } from './check/index.js';
import { CONFIG_FILE } from './config/load.js';
import { repoConfigLoader } from './config/repo.js';
import { runFlakeReport } from './flakes/report.js';
import { parseRepo } from './github/status.js';
import { runProtect } from './github/protect.js';
import { hookCommand } from './hook/index.js';
import { hookInstallCommand, installCommand, wrapScriptsCommand } from './install/index.js';
import { cancelCommand, jobsCommand, waitCommand } from './jobs/commands.js';
import { runCommand } from './run-command/index.js';
import { stopCommand } from './scheduler/client/index.js';
import type {
  CheckFlags,
  HookInstallFlags,
  InstallFlags,
  ReplayFlags,
  ReportFlags,
  RunContext,
  RunFlags,
  WaitFlags,
  WrapScriptsFlags
} from './scheduler/contract/index.js';
import { replayCommand, reportCommand } from './scheduler/log/commands.js';
import { signoffCommand } from './signoff/command.js';
import { resolveSignoffOptions, type SignoffFlags } from './signoff/flags.js';
import { statusCommand } from './status/index.js';
import { runTimingCheck } from './timing/run.js';

export { resolveSignoffOptions, type SignoffFlags };

export interface ProtectFlags {
  dryRun?: boolean;
  repo?: string;
  config?: string;
}

export interface FlakeReportFlags {
  config?: string;
}

export interface BurnInFlags {
  base: string;
  head: string;
  config?: string;
}

export interface TimingCheckFlags {
  head: string;
  config?: string;
}

function readVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

const collect = (value: string, previous: string[]): string[] => [...previous, value];

export function buildProgram(
  actions: {
    signoff: (flags: SignoffFlags) => Promise<number>;
    protect: (flags: ProtectFlags) => Promise<number>;
    flakeReport: (flags: FlakeReportFlags) => Promise<number>;
    burnIn: (flags: BurnInFlags) => Promise<number>;
    timingCheck: (flags: TimingCheckFlags) => Promise<number>;
    check: (flags: CheckFlags) => Promise<number>;
    run: (flags: RunFlags) => Promise<number>;
    wait: (flags: WaitFlags) => Promise<number>;
    cancel: (flags: { job: string }) => Promise<number>;
    jobs: (flags: { all?: boolean; json?: boolean }) => Promise<number>;
    status: (flags: { json?: boolean }) => Promise<number>;
    schedulerReport: (flags: ReportFlags) => Promise<number>;
    schedulerReplay: (flags: ReplayFlags) => Promise<number>;
    schedulerStop: (flags: Record<string, never>) => Promise<number>;
    hook: (flags: Record<string, never>) => Promise<number>;
    hookInstall: (flags: HookInstallFlags) => Promise<number>;
    wrapScripts: (flags: WrapScriptsFlags) => Promise<number>;
    install: (flags: InstallFlags) => Promise<number>;
  },
  setExit: (code: number) => void
): Command {
  const program = new Command('chreode')
    .description('A deterministic, selective, unavoidable local-CI gate')
    .version(readVersion());

  program
    .command('signoff')
    .description('merge the base branch, run the steps the changes need, push, post the status')
    .option(
      '--full',
      'ignore the incremental base and earlier passes; run every step (env CHREODE_FULL=1)'
    )
    .option(
      '--dry-run',
      'merge origin/<baseBranch> and run afterMerge as usual, then print the plan and stop ' +
        'without running steps (add --no-merge for a side-effect-free look)'
    )
    .option('--no-merge', 'do not merge origin/<baseBranch> first (env CHREODE_NO_MERGE=1)')
    .option(
      '--no-push',
      'do not push; the commit must already be on origin (env CHREODE_NO_PUSH=1)'
    )
    .option('--allow-stderr', 'downgrade policed stderr to a warning (env CHREODE_ALLOW_STDERR=1)')
    .option('--base <ref>', 'diff from this ref instead of the last signoff')
    .option('--skip <label>', 'skip a planned step; repeatable; named in the status', collect, [])
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .option('--json', 'print the result as JSON')
    .option('--wait <duration>', 'wait at most this long for the job (e.g. 30s, 10m, 1h)')
    .option('--no-detach', 'stay attached to the job until it ends')
    .action(async (flags: SignoffFlags) => setExit(await actions.signoff(flags)));

  program
    .command('check')
    .description('run the steps the changes need, without merging, pushing or posting a status')
    .option('--base <ref>', 'diff from this ref instead of the last passing check')
    .option('--full', 'ignore the incremental base and earlier passes; run every step')
    .option('--skip <label>', 'skip a planned step; repeatable', collect, [])
    .option('--allow-stderr', 'downgrade policed stderr to a warning')
    .option('--json', 'print the result as JSON')
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .option('--wait <duration>', 'wait at most this long for the job (e.g. 30s, 10m, 1h)')
    .option('--no-detach', 'stay attached to the job until it ends')
    .action(async (flags: CheckFlags) => setExit(await actions.check(flags)));

  program
    .command('run')
    .description('run a command through the scheduler')
    .argument('<command...>', 'the command and its arguments, after --')
    .option('--label <label>', 'name the run')
    .option('--json', 'print the result as JSON')
    .option('--wait <duration>', 'wait at most this long for the job (e.g. 30s, 10m, 1h)')
    .option('--no-detach', 'stay attached to the job until it ends')
    .action(async (command: string[], options: Omit<RunFlags, 'command'>) =>
      setExit(await actions.run({ ...options, command }))
    );

  program
    .command('wait')
    .description('wait for a job to end')
    .argument('<job>', 'the job id')
    .option('--wait <duration>', 'wait at most this long (e.g. 30s, 10m, 1h)')
    .option('--json', 'print the result as JSON')
    .action(async (job: string, options: Omit<WaitFlags, 'job'>) =>
      setExit(await actions.wait({ ...options, job }))
    );

  program
    .command('cancel')
    .description('cancel a job')
    .argument('<job>', 'the job id')
    .action(async (job: string, options: Record<string, never>) =>
      setExit(await actions.cancel({ ...options, job }))
    );

  program
    .command('jobs')
    .description('list jobs')
    .option('--all', 'include ended jobs')
    .option('--json', 'print the list as JSON')
    .action(async (flags: { all?: boolean; json?: boolean }) => setExit(await actions.jobs(flags)));

  program
    .command('status')
    .description("show the scheduler's state")
    .option('--json', 'print the state as JSON')
    .action(async (flags: { json?: boolean }) => setExit(await actions.status(flags)));

  const scheduler = program.command('scheduler').description('inspect and control the scheduler');

  scheduler
    .command('report')
    .description("summarize the scheduler's log")
    .option('--since <duration>', 'only entries this recent (e.g. 1h, 7d)')
    .option('--json', 'print the report as JSON')
    .action(async (flags: ReportFlags) => setExit(await actions.schedulerReport(flags)));

  scheduler
    .command('replay')
    .description("replay the scheduler's log under a policy")
    .requiredOption('--policy <name>', 'the policy to replay under')
    .option('--params <file>', "the policy's parameters, as a JSON file")
    .option('--since <duration>', 'only entries this recent (e.g. 1h, 7d)')
    .action(async (flags: ReplayFlags) => setExit(await actions.schedulerReplay(flags)));

  scheduler
    .command('stop')
    .description('stop the scheduler')
    .action(async () => setExit(await actions.schedulerStop({})));

  const hook = program
    .command('hook')
    .description('answer an agent hook, reading its event on stdin')
    .action(async () => setExit(await actions.hook({})));

  hook
    .command('install')
    .description("install chreode's agent hooks")
    .option('--dry-run', 'print the changes without making them')
    .action(async (flags: HookInstallFlags) => setExit(await actions.hookInstall(flags)));

  program
    .command('wrap-scripts')
    .description('route the package scripts that run mediated commands through chreode')
    .option('--dry-run', 'print the changes without making them')
    .option('--check', 'exit 1 if any script needs wrapping')
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .action(async (flags: WrapScriptsFlags) => setExit(await actions.wrapScripts(flags)));

  program
    .command('install')
    .description('set the repository up: wrap scripts, install hooks, protect the base branch')
    .option('--dry-run', 'print the changes without making them')
    .option('--no-protect', 'do not protect the base branch')
    .option('--repo <owner/name>', 'target repository (default: gh repo view)')
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .action(async (flags: InstallFlags) => setExit(await actions.install(flags)));

  program
    .command('protect')
    .description('require the signoff status on the base branch (idempotent)')
    .option('--dry-run', 'print the payloads without applying them')
    .option('--repo <owner/name>', 'target repository (default: gh repo view)')
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .action(async (flags: ProtectFlags) => setExit(await actions.protect(flags)));

  program
    .command('flake-report')
    .description('report logged flakes to GitHub issues; exit 1 if any reached the threshold')
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .action(async (flags: FlakeReportFlags) => setExit(await actions.flakeReport(flags)));

  program
    .command('burn-in')
    .description('run the test files changed in base..head repeatedly, with retries off')
    .requiredOption('--base <sha>', 'diff from this commit')
    .requiredOption('--head <sha>', 'diff to this commit')
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .action(async (flags: BurnInFlags) => setExit(await actions.burnIn(flags)));

  program
    .command('timing-check')
    .description(
      'fail if the branch adds timing crutches to tests (fixed waits, raised timeouts or retries, skips)'
    )
    .option('--head <sha>', 'check origin/<baseBranch>...this commit', 'HEAD')
    .option('--config <path>', `config file (default: <repo root>/${CONFIG_FILE})`)
    .action(async (flags: TimingCheckFlags) => setExit(await actions.timingCheck(flags)));

  return program;
}

const RUN_FORM = 'chreode run [options] -- <command...>';

const HOLDS_GONE =
  'run --holds: removed in 1.0. Let the command pick a free port; ' +
  'run commands that share files one after the other';

const HELP = ['--help', '-h'];

/**
 * How `main` takes the words after `run`, checked on the raw words because commander drops the
 * `--`. `help`: a `--help` or `-h` before the first `--` (anywhere, with no `--`), even where an
 * option's value should be; `main` then gives the program `run --help`. `ok`: only `run`'s own
 * options before the first `--`, each value-taking one with its value before it, and at least one
 * word after it. `holds`: as `ok` up to a `--holds`, which is gone. `form`: anything else.
 */
function runWords(run: Command, words: string[]): 'help' | 'ok' | 'holds' | 'form' {
  const sep = words.indexOf('--');
  const before = sep === -1 ? words : words.slice(0, sep);
  if (before.some((w) => HELP.includes(w))) return 'help';
  if (sep === -1 || sep === words.length - 1) return 'form';
  const options = run.createHelp().visibleOptions(run);
  for (let i = 0; i < before.length; i++) {
    const word = before[i]!;
    const eq = word.startsWith('--') ? word.indexOf('=') : -1;
    const flag = eq === -1 ? word : word.slice(0, eq);
    if (flag === '--holds') return 'holds';
    const option = options.find((o) => o.long === flag || o.short === flag);
    if (!option) return 'form';
    if (eq !== -1 && !option.required) return 'form';
    if (eq === -1 && option.required && ++i >= before.length) return 'form';
  }
  return 'ok';
}

export async function main(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  ctx?: RunContext
): Promise<number> {
  let code = 0;
  const program = buildProgram(
    {
      signoff: async (flags) => signoffCommand(flags, ctx ?? null, { env }),
      protect: async (flags) =>
        runProtect(await repoConfigLoader(flags.config)(), {
          dryRun: flags.dryRun === true,
          repo: flags.repo ? parseRepo(flags.repo) : null
        }),
      flakeReport: async (flags) => runFlakeReport(await repoConfigLoader(flags.config)()),
      burnIn: async (flags) =>
        runBurnIn((await repoConfigLoader(flags.config)()).burnIn, {
          base: flags.base,
          head: flags.head
        }),
      timingCheck: async (flags) =>
        runTimingCheck(await repoConfigLoader(flags.config)(), flags.head),
      check: async (flags) => checkCommand(flags, ctx ?? null, { env }),
      run: async (flags) => runCommand(flags, ctx ?? null, { env }),
      wait: async (flags) => waitCommand(flags, null),
      cancel: async (flags) => cancelCommand(flags, null),
      jobs: async (flags) => jobsCommand(flags, null),
      status: async (flags) => statusCommand(flags, null),
      schedulerReport: async (flags) => reportCommand(flags, null),
      schedulerReplay: async (flags) => replayCommand(flags, null),
      schedulerStop: async () => stopCommand({}, null),
      hook: async () => hookCommand({}, null),
      hookInstall: async (flags) => hookInstallCommand(flags, null),
      wrapScripts: async (flags) => wrapScriptsCommand(flags, null),
      install: async (flags) => installCommand(flags, null)
    },
    (c) => {
      code = c;
    }
  );
  const words = argv.slice(2);
  const run = program.commands.find((c) => c.name() === 'run')!;
  const verdict = words[0] === 'run' ? runWords(run, words.slice(1)) : 'ok';
  if (verdict === 'form') {
    console.error(`[chreode] usage: ${RUN_FORM}`);
    return 1;
  }
  if (verdict === 'holds') {
    console.error(`[chreode] ${HOLDS_GONE}`);
    return 1;
  }
  // A help word wins even where an option's value should be, so the parser gets `run --help` alone.
  const parsed = verdict === 'help' ? [...argv.slice(0, 2), 'run', '--help'] : argv;
  try {
    await program.parseAsync(parsed);
  } catch (err) {
    console.error(`[chreode] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  return code;
}

/** npm installs the bin as a symlink, so compare real paths, not the invoked path. */
export function isInvokedDirectly(moduleUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isInvokedDirectly(import.meta.url, process.argv[1])) {
  main().then(
    (c) => {
      process.exitCode = c;
    },
    (err: unknown) => {
      console.error(err);
      process.exitCode = 1;
    }
  );
}
