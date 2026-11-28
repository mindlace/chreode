import { execFileSync, execSync, spawn } from 'node:child_process';
import { forwardToGroup, type SignalSource } from './group.js';

/** Run a program (no shell) and return its stdout. Throws on non-zero exit; the error
 *  message carries the program's stderr. */
export type Exec = (file: string, args: readonly string[]) => string;

export const defaultExec: Exec = (file, args) =>
  execFileSync(file, [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024
  });

/** Run a shell command with inherited stdio (for long, chatty commands). */
export type Run = (command: string, env?: NodeJS.ProcessEnv) => void;

export const defaultRun: Run = (command, env) => {
  execSync(command, { stdio: 'inherit', env: env ?? process.env });
};

/**
 * Run a shell command with inherited stdio in its OWN process group, calling onSpawn with
 * the pid (also the group id). Being in its own group it no longer receives the terminal's
 * Ctrl-C, so SIGINT/SIGTERM from `signals` are forwarded to the group: SIGTERM, SIGKILL
 * after INTERRUPT_GRACE_MS, SIGKILL at once on a second signal. Resolves on exit 0; rejects
 * on a non-zero exit, death by signal, or a spawn error.
 */
export function runShell(
  command: string,
  env: NodeJS.ProcessEnv,
  onSpawn: (pid: number) => void,
  signals: SignalSource = process
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, stdio: 'inherit', detached: true, env });
    if (child.pid !== undefined) onSpawn(child.pid);

    const group = forwardToGroup(child, signals);

    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      group.dispose();
      if (error) reject(error);
      else resolve();
    };
    child.on('error', (error) => finish(error));
    child.on('exit', (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(`${command} ${signal ? `was killed by ${signal}` : `exited ${code}`}`));
    });
  });
}

export function lines(out: string): string[] {
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}
