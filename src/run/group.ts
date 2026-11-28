export interface SignalSource {
  on(event: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
}

/** After forwarding SIGINT/SIGTERM, how long a step gets to exit before its group is SIGKILLed. */
export const INTERRUPT_GRACE_MS = 3_000;

/** What a forwarded signal reaches: the child's whole process group, or the child alone. */
export type ForwardTarget = 'group' | 'process';

export interface GroupForwarding {
  /** Signal the target (the child's whole process group, or the child alone); a target
   *  already gone is ignored. */
  killGroup(signal: NodeJS.Signals): void;
  /** Whether a SIGINT/SIGTERM has been forwarded. */
  interrupted(): boolean;
  /** Stop forwarding: clear the grace timer, reap the group's survivors if interrupted (target
   *  `group` only; a process alone is not signalled after it exits), remove listeners. */
  dispose(): void;
}

/**
 * A command spawned detached is its own process group and no longer receives the terminal's
 * Ctrl-C, so SIGINT/SIGTERM arriving at `signals` are forwarded to the group: SIGTERM, then
 * SIGKILL after INTERRUPT_GRACE_MS, or SIGKILL at once on a second signal. With `target`
 * `process`, for a command left in the caller's group, the same signals reach the child alone.
 */
export function forwardToGroup(
  child: { pid?: number },
  signals: SignalSource,
  target: ForwardTarget = 'group'
): GroupForwarding {
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      if (child.pid !== undefined) {
        process.kill(target === 'group' ? -child.pid : child.pid, signal);
      }
    } catch {
      // Target already gone.
    }
  };
  let interrupted = false;
  let graceTimer: NodeJS.Timeout | undefined;
  const onSignal = () => {
    if (interrupted) {
      // A second Ctrl-C means "now".
      killGroup('SIGKILL');
      return;
    }
    interrupted = true;
    killGroup('SIGTERM');
    graceTimer = setTimeout(() => killGroup('SIGKILL'), INTERRUPT_GRACE_MS);
    graceTimer.unref();
  };
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);
  return {
    killGroup,
    interrupted: () => interrupted,
    dispose() {
      clearTimeout(graceTimer);
      // Reap survivors of the leader's exit (e.g. TERM-ignoring grandchildren). A process
      // alone has no survivors once it has exited, and its pid may already be reused.
      if (interrupted && target === 'group') killGroup('SIGKILL');
      signals.off('SIGINT', onSignal);
      signals.off('SIGTERM', onSignal);
    }
  };
}
