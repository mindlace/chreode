import { spawn } from 'node:child_process';
import type { AllowlistEntry } from '../config/types.js';
import { underGrant } from '../scheduler/contract/env.js';
import type { StepAttempt } from '../scheduler/contract/index.js';
import type { PlannedStep } from '../signoff/plan.js';
import { forwardToGroup, type SignalSource } from './group.js';
import { keepOutput, type KeptOutput } from './output.js';
import { decidePolicedOutcome } from './stderr.js';

export { INTERRUPT_GRACE_MS, type SignalSource } from './group.js';

export interface RunResult {
  /** Exit code, or null when killed by a signal. */
  code: number | null;
  timedOut: boolean;
  interrupted: boolean;
  /** Ended because `stop` was aborted, and its whole process group is gone. */
  stopped?: boolean;
  /** Present only when captureStderr was set. */
  stderr?: string;
}

export interface RunOptions {
  /** stdout stays live; stderr is piped, buffered and returned. */
  captureStderr?: boolean;
  /** A file descriptor that takes stdout, and stderr unless it is captured. */
  outputFd?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Where SIGINT/SIGTERM arrive; defaults to the process. Injectable for tests. */
  signals?: SignalSource;
  /** When aborted, ends the command as an interrupt does, unless it has already ended. */
  stop?: AbortSignal;
  /** Called once with the child's pid as soon as it has been spawned. */
  onSpawn?: (pid: number) => void;
}

/** After exit, how long to wait for a captured stderr pipe to drain. A grandchild that
 *  inherited the pipe can hold it open; this bounds the wait. */
const STDERR_DRAIN_MS = 2_000;

/** How long to wait for the processes of a stopped step to be gone once they have SIGKILL, and
 *  how often to look. */
const GONE_LIMIT_MS = 2_000;
const GONE_CHECK_MS = 10;

/** Resolves when the group has no process left, so that its memory is free. */
async function groupGone(pid: number): Promise<void> {
  for (const until = Date.now() + GONE_LIMIT_MS; Date.now() < until;) {
    try {
      process.kill(-pid, 0);
    } catch (err) {
      // macOS answers EPERM for a group whose last processes are still ending.
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
    await new Promise((resolve) => setTimeout(resolve, GONE_CHECK_MS));
  }
}

/**
 * Run a shell command with a hard wall-clock timeout. The command runs in its OWN process
 * group (detached) so a timeout can SIGKILL the whole tree, not just the wrapping shell.
 * Being in its own group, it no longer receives the terminal's Ctrl-C, so SIGINT/SIGTERM
 * delivered to us are forwarded to the group. Never rejects.
 */
export function runWithTimeout(
  cmd: string,
  timeoutMs: number,
  opts: RunOptions = {}
): Promise<RunResult> {
  const capture = opts.captureStderr ?? false;
  const signals: SignalSource = opts.signals ?? process;
  const out = opts.outputFd ?? 'inherit';
  return new Promise((resolve) => {
    const child = spawn(cmd, {
      shell: true,
      stdio: ['inherit', out, capture ? 'pipe' : out],
      detached: true,
      env: opts.env ?? process.env,
      cwd: opts.cwd
    });
    if (child.pid !== undefined) opts.onSpawn?.(child.pid);
    let stderrBuf = '';
    let stderrEnded = !capture || child.stderr === null;
    let exitCode: number | null | undefined;
    let timedOut = false;
    let settled = false;
    let stopped = false;

    const group = forwardToGroup(child, signals);
    const timer = setTimeout(() => {
      timedOut = true;
      group.killGroup('SIGKILL');
    }, timeoutMs);

    const onStop = () => {
      // Two turns of the event loop, so that an exit Node has not told of yet is heard first: a
      // step that ended by itself keeps its result.
      setImmediate(() =>
        setImmediate(() => {
          if (settled || exitCode !== undefined || timedOut || group.interrupted()) return;
          stopped = group.end();
          if (stopped) clearTimeout(timer);
        })
      );
    };
    opts.stop?.addEventListener('abort', onStop, { once: true });
    if (opts.stop?.aborted) onStop();

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.stop?.removeEventListener('abort', onStop);
      group.dispose();
      const result: RunResult = {
        code,
        timedOut,
        interrupted: group.interrupted(),
        stopped,
        stderr: capture ? stderrBuf : undefined
      };
      if (stopped && child.pid !== undefined) void groupGone(child.pid).then(() => resolve(result));
      else resolve(result);
    };

    if (capture && child.stderr) {
      // setEncoding decodes through a StringDecoder, so a multi-byte character split across
      // chunks is not corrupted.
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrBuf += chunk;
      });
      child.stderr.on('end', () => {
        stderrEnded = true;
        if (exitCode !== undefined) finish(exitCode);
      });
    }
    child.on('exit', (code) => {
      exitCode = code;
      if (stderrEnded) finish(code);
      else setTimeout(() => finish(code), STDERR_DRAIN_MS).unref();
    });
    child.on('error', () => finish(1));
  });
}

function formatDuration(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`;
}

export function timeoutMessage(label: string, timeoutMs: number): string {
  return (
    `\n[chreode] TIMED OUT at: ${label} after ${formatDuration(timeoutMs)}. Suspect a ` +
    `contending process or a genuinely slow machine. Killed the step's process tree.`
  );
}

export interface StepRunOptions {
  allowStderr: boolean;
  allowlist: readonly AllowlistEntry[];
  env?: NodeJS.ProcessEnv;
  log?: (m: string) => void;
  error?: (m: string) => void;
  writeStderr?: (s: string) => void;
  runImpl?: (cmd: string, timeoutMs: number, opts: RunOptions) => Promise<RunResult>;
  now?: () => number;
  /** Keep the step's output apart and print it whole when the step ends. */
  keepOutput?: boolean;
  /** When aborted, the step is stopped, its outcome is `requeued` and nothing is printed of it. */
  stop?: AbortSignal;
  writeStdout?: (chunk: Uint8Array) => void;
  openOutput?: (label: string) => KeptOutput | null;
}

/** How an attempt ended and what is printed about it. */
interface Verdict {
  outcome: StepAttempt['outcome'];
  print: () => void;
}

function judge(
  step: PlannedStep,
  r: RunResult,
  opts: StepRunOptions,
  error: (m: string) => void,
  writeStderr: (s: string) => void
): Verdict {
  const withStderr = (outcome: Verdict['outcome'], text: string): Verdict => ({
    outcome,
    print: () => {
      if (r.stderr) writeStderr(r.stderr);
      error(text);
    }
  });
  const passed: Verdict = { outcome: 'passed', print: () => {} };
  const failedExit = `\n[chreode] FAILED at: ${step.label} (exit ${r.code})`;

  // First: a run that was cancelled stops, even when the step then outlived its timeout.
  if (r.interrupted) return withStderr('interrupted', `\n[chreode] INTERRUPTED at: ${step.label}`);
  if (r.stopped) return { outcome: 'requeued', print: () => {} };
  if (r.timedOut) return withStderr('timed-out', timeoutMessage(step.label, step.timeoutMs));
  if (!step.policeStderr) {
    return r.code === 0 ? passed : { outcome: 'failed', print: () => error(failedExit) };
  }

  const outcome = decidePolicedOutcome({ code: r.code, stderr: r.stderr }, opts.allowlist);
  if (outcome.kind === 'pass') return passed;
  if (outcome.kind === 'fail-exit') return withStderr('failed', failedExit);
  const offending = (text: string) => () => {
    error(text);
    for (const line of outcome.offendingLines) writeStderr(`${line}\n`);
  };
  if (opts.allowStderr) {
    return {
      outcome: 'allowed-stderr',
      print: offending(
        `\n[chreode] ${step.label} wrote unexpected stderr, allowed by --allow-stderr:`
      )
    };
  }
  return {
    outcome: 'failed-stderr',
    print: offending(
      `\n[chreode] FAILED at: ${step.label}: it exited 0 but wrote unexpected stderr.\n` +
        `[chreode] A passing step that logs errors is still a failure: fix it at the source.\n` +
        `[chreode] Allowlisting genuinely benign noise is a reviewed change to stderrAllowlist\n` +
        `[chreode] in chreode.config.ts, with a reason. --allow-stderr bypasses for one run.\n` +
        `[chreode] Offending lines:`
    )
  };
}

/** Run one planned step and describe the attempt instead of throwing. Prints what the
 *  signoff run has always printed, or with `keepOutput` a line at the start and the rest as one
 *  block at the end. `env` overlays the child's environment; `onSpawn` gets the child's pid. */
export async function runStepAttempt(
  step: PlannedStep,
  opts: StepRunOptions,
  env: Record<string, string>,
  onSpawn: (pid: number) => void
): Promise<StepAttempt> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const error = opts.error ?? ((m: string) => console.error(m));
  const writeStdout = opts.writeStdout ?? ((b: Uint8Array) => void process.stdout.write(b));
  const writeStderr = opts.writeStderr ?? ((s: string) => void process.stderr.write(s));
  const runImpl = opts.runImpl ?? runWithTimeout;
  const now = opts.now ?? Date.now;

  const apart = opts.keepOutput === true;
  const kept = apart ? (opts.openOutput ?? keepOutput)(step.label) : null;
  try {
    if (apart) {
      const where = kept === null ? '' : ` (output: ${kept.path})`;
      log(`[chreode] ${step.label}: started: ${step.command}${where}`);
    } else {
      log(`\n[chreode] ${step.label}: ${step.command}`);
    }
    const startedAt = now();
    const r = await runImpl(step.command, step.timeoutMs, {
      captureStderr: step.policeStderr,
      env: underGrant({ ...(opts.env ?? process.env), CHREODE_SIGNOFF: '1' }, env),
      onSpawn,
      stop: opts.stop,
      ...(kept === null ? {} : { outputFd: kept.fd })
    });
    const durationMs = now() - startedAt;
    const { outcome, print } = judge(step, r, opts, error, writeStderr);
    if (apart && outcome !== 'requeued') {
      // Nothing here waits, so no other step's lines fall inside the block.
      const shown = outcome === 'failed-stderr' ? 'failed' : outcome;
      log(`[chreode] ${step.label}: ${shown} in ${formatDuration(durationMs)}`);
      kept?.print(writeStdout);
    }
    print();
    return { outcome, exitCode: r.code, durationMs };
  } finally {
    kept?.discard();
  }
}
