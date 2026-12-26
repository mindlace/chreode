import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { defaultExec } from '../run/exec.js';
import { openSession } from '../scheduler/client/index.js';
import {
  ENV,
  repoId,
  underGrant,
  variantOf,
  type CommandFn,
  type Grant,
  type RunFlags,
  type Session,
  type UnitSpec
} from '../scheduler/contract/index.js';
import { commandDeps, runsInline, submitAndWatch, type CommandDeps } from '../signoff/command.js';

export interface RunCommandDeps extends CommandDeps {
  openSession: typeof openSession;
  repo: () => string;
  spawn: typeof nodeSpawn;
  onSignal: (fn: (signal: NodeJS.Signals) => void) => () => void;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  now: () => number;
}

const FORWARDED: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

function defaultOnSignal(fn: (signal: NodeJS.Signals) => void): () => void {
  for (const signal of FORWARDED) process.on(signal, fn);
  return () => {
    for (const signal of FORWARDED) process.off(signal, fn);
  };
}

type Ended = { error: Error } | { code: number | null; signal: NodeJS.Signals | null };

export const runCommand: CommandFn<RunFlags, RunCommandDeps> = async (flags, ctx, deps) => {
  const d: RunCommandDeps = {
    ...commandDeps(deps),
    openSession,
    repo: () => repoId(defaultExec),
    spawn: nodeSpawn,
    onSignal: defaultOnSignal,
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    now: Date.now,
    ...deps
  };
  const say = (line: string): void => {
    d.io.stderr.write(`[chreode] ${line}\n`);
  };

  const [file, ...args] = flags.command;
  if (file === undefined) {
    say('run needs a command after --');
    return 1;
  }

  if (!runsInline(flags, ctx, d.env)) {
    const outcome = await submitAndWatch('run', flags, d);
    if (outcome !== 'inline') return outcome;
  }

  const insideGrant = (d.env[ENV.grant] ?? '') !== '';
  const unit: UnitSpec = {
    key: {
      repo: d.repo(),
      label: flags.label ?? `run:${path.basename(file)}`,
      variant: variantOf(flags.command)
    },
    cwd: d.cwd(),
    command: flags.command.join(' '),
    holds: flags.holds ?? []
  };

  const session = await d.openSession(
    { origin: 'run', units: [unit] },
    {
      env: d.env,
      log: (m) => {
        d.io.stderr.write(m + '\n');
      },
      ...(ctx === null ? {} : { onWait: ctx.onWait, signal: ctx.signal })
    }
  );
  let exitCode: number;
  try {
    exitCode = await runInSession(session);
  } finally {
    await session.close();
  }
  if (flags.json === true && ctx === null) {
    d.io.stdout.write(JSON.stringify({ exitCode, steps: [] }) + '\n');
  }
  return exitCode;

  async function runInSession(session: Session): Promise<number> {
    let grant: Grant;
    try {
      grant = await session.acquire(0);
    } catch (err) {
      say(err instanceof Error ? err.message : String(err));
      return 1;
    }

    const startedAt = d.now();
    const couldNotStart = async (error: Error): Promise<number> => {
      say(`could not start ${file}: ${error.message}`);
      await grant.release({ state: 'failed', exitCode: null, durationMs: 0 });
      return 1;
    };

    let child: ReturnType<typeof d.spawn>;
    try {
      child = d.spawn(file, args, {
        detached: !insideGrant,
        stdio: ['ignore', 'inherit', 'inherit'],
        cwd: unit.cwd,
        env: underGrant(d.env, grant.env)
      });
    } catch (err) {
      return await couldNotStart(err instanceof Error ? err : new Error(String(err)));
    }

    let forwarded = false;
    let unsubscribe: (() => void) | null = null;
    const ended = new Promise<Ended>((resolve) => {
      child.once('error', (error: Error) => {
        resolve({ error });
      });
      child.once('exit', (code, signal) => {
        resolve({ code, signal });
      });
    });

    const pid = child.pid;
    if (pid !== undefined) {
      grant.started(pid, pid);
      unsubscribe = d.onSignal((signal) => {
        forwarded = true;
        try {
          d.kill(insideGrant ? pid : -pid, signal);
        } catch {
          // the process or group is already gone
        }
      });
    }

    const result = await ended;
    unsubscribe?.();

    if ('error' in result) {
      return await couldNotStart(result.error);
    }

    const durationMs = d.now() - startedAt;
    const { code } = result;
    const state = forwarded ? 'interrupted' : code === 0 ? 'passed' : 'failed';
    await grant.release({ state, exitCode: code, durationMs });
    return code ?? 1;
  }
};
