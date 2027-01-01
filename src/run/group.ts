export interface SignalSource {
  on(event: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
}

type Listener = () => void;

/** Who hears the signals of each source. One pair of listeners per source serves them all, so
 *  many steps at once do not set off Node's warning about leaked listeners. */
const hearing = new WeakMap<SignalSource, { all: Set<Listener>; fanOut: Listener }>();

/** Calls `fn` on every SIGINT or SIGTERM arriving at `signals`, until the returned function is
 *  called. */
export function onInterrupt(signals: SignalSource, fn: Listener): () => void {
  let shared = hearing.get(signals);
  if (shared === undefined) {
    const all = new Set<Listener>();
    const fanOut = () => {
      for (const listener of [...all]) listener();
    };
    shared = { all, fanOut };
    hearing.set(signals, shared);
    signals.on('SIGINT', fanOut);
    signals.on('SIGTERM', fanOut);
  }
  const { all, fanOut } = shared;
  // Its own function, so that the same `fn` may be given twice.
  const listener = () => fn();
  all.add(listener);
  return () => {
    if (!all.delete(listener) || all.size > 0) return;
    hearing.delete(signals);
    signals.off('SIGINT', fanOut);
    signals.off('SIGTERM', fanOut);
  };
}

/** After forwarding SIGINT/SIGTERM, how long a step gets to exit before its group is SIGKILLed. */
export const INTERRUPT_GRACE_MS = 3_000;

/** What a forwarded signal reaches: the child's whole process group, or the child alone. */
export type ForwardTarget = 'group' | 'process';

export interface GroupForwarding {
  /** Signal the target (the child's whole process group, or the child alone); a target
   *  already gone is ignored. False when there was none to signal. */
  killGroup(signal: NodeJS.Signals): boolean;
  /** End the target as an interrupt does: SIGTERM, then SIGKILL after INTERRUPT_GRACE_MS. False
   *  when it was already gone. */
  end(): boolean;
  /** Whether a SIGINT/SIGTERM has been forwarded. */
  interrupted(): boolean;
  /** Stop forwarding: clear the grace timer, reap the group's survivors if it was ended (target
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
  const killGroup = (signal: NodeJS.Signals): boolean => {
    if (child.pid === undefined) return false;
    try {
      return process.kill(target === 'group' ? -child.pid : child.pid, signal);
    } catch {
      // Target already gone.
      return false;
    }
  };
  let interrupted = false;
  let graceTimer: NodeJS.Timeout | undefined;
  const end = (): boolean => {
    const reached = killGroup('SIGTERM');
    if (graceTimer === undefined) {
      graceTimer = setTimeout(() => killGroup('SIGKILL'), INTERRUPT_GRACE_MS);
      graceTimer.unref();
    }
    return reached;
  };
  const onSignal = () => {
    if (interrupted) {
      // A second Ctrl-C means "now".
      killGroup('SIGKILL');
      return;
    }
    interrupted = true;
    end();
  };
  const unlisten = onInterrupt(signals, onSignal);
  return {
    killGroup,
    end,
    interrupted: () => interrupted,
    dispose() {
      clearTimeout(graceTimer);
      // Reap survivors of the leader's exit (e.g. TERM-ignoring grandchildren). A process
      // alone has no survivors once it has exited, and its pid may already be reused.
      if (graceTimer !== undefined && target === 'group') killGroup('SIGKILL');
      unlisten();
    }
  };
}
