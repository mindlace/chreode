import { schedulerPaths } from '../contract/paths.js';
import { KNOWN_REASONS, PROTOCOL, type SchedulerMessage } from '../contract/protocol.js';
import type { ClientDeps } from './deps.js';
import { aborted, TIMED_OUT, within } from './timing.js';
import type { Channel } from './transport.js';
import { isOlder } from './version.js';

export const CONNECT_RETRY_MS = 100;
export const START_LIMIT_MS = 10_000;
export const HELLO_LIMIT_MS = 5_000;
export const RETIRING_RETRY_MS = 2_000;
/** Shorter than RETIRING_RETRY_MS, so that the client replacing an older scheduler usually starts
 *  the next one before an older client that waits as well. */
export const UPGRADE_RETRY_MS = 200;

export const RETIRING_LINE = '[chreode] waiting for an older scheduler to finish its work';

export type UnavailableKind = 'not-running' | 'no-start' | 'no-hello' | 'retiring';

export class SchedulerUnavailable extends Error {
  constructor(
    public kind: UnavailableKind,
    why: string
  ) {
    super(why);
    this.name = 'SchedulerUnavailable';
  }
}

export interface Connected {
  channel: Channel;
  welcome: Extract<SchedulerMessage, { type: 'welcome' }>;
}

export interface ConnectOptions {
  start: boolean;
  deadline: number;
  /** True once nobody wants the connection any more: it then stops and closes what it opened. */
  stopped?: () => boolean;
  /** Stops it as `stopped` does, and its abort also ends at once the wait in progress. */
  signal?: AbortSignal | null;
  /** Told the retiring line on the first `retiring` answer it waits out, and never again. */
  onRetiring?: (line: string) => void;
}

/** What a wait yields when the signal aborted first. */
const HALTED: unique symbol = Symbol('halted');
type Halt = Promise<typeof HALTED>;

/** The caller that stopped it ignores this error. */
const unwanted = (kind: UnavailableKind): SchedulerUnavailable =>
  new SchedulerUnavailable(kind, 'the connection is no longer wanted');

async function tryConnect(deps: ClientDeps, socket: string): Promise<Channel | null> {
  try {
    return await deps.transport.connect(socket);
  } catch {
    return null;
  }
}

/** Connects once; when the signal aborts first, a connection that arrives later is closed. */
async function connectOnce(
  deps: ClientDeps,
  socket: string,
  halt: Halt
): Promise<Channel | null | typeof HALTED> {
  const connecting = tryConnect(deps, socket);
  const result = await Promise.race([connecting, halt]);
  if (result === HALTED) void connecting.then((late) => late?.close());
  return result;
}

async function startAndConnect(
  deps: ClientDeps,
  stopped: () => boolean,
  halt: Halt
): Promise<Channel> {
  const paths = schedulerPaths(deps.env);
  if (stopped()) throw unwanted('no-start');
  try {
    deps.spawnScheduler(paths, deps.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SchedulerUnavailable('no-start', `it could not be started: ${message}`);
  }
  let stop = false;
  const retrying = (async (): Promise<Channel | null> => {
    while (!stop) {
      await deps.sleep(CONNECT_RETRY_MS);
      if (stop || stopped()) return null;
      const channel = await tryConnect(deps, paths.socket);
      if (channel !== null) return channel;
    }
    return null;
  })();
  const result = await within(Promise.race([retrying, halt]), START_LIMIT_MS, deps);
  stop = true;
  if (result === TIMED_OUT) {
    // A connect still in flight may yet open a channel nobody would use.
    void retrying.then((late) => late?.close());
    throw new SchedulerUnavailable('no-start', 'it did not start within 10 s');
  }
  if (stopped() || result === HALTED) {
    // The retry loop may still be connecting; whatever it opens, or opened, nobody will use.
    void retrying.then((late) => late?.close());
    throw unwanted('no-start');
  }
  if (result === null) throw new SchedulerUnavailable('no-start', 'it did not start within 10 s');
  return result;
}

async function hello(
  deps: ClientDeps,
  channel: Channel,
  halt: Halt,
  protocol = PROTOCOL
): Promise<SchedulerMessage | null> {
  const first = new Promise<SchedulerMessage | null>((resolve) => {
    channel.onMessage((message) => resolve(message));
    channel.onClose(() => resolve(null));
  });
  channel.send({
    type: 'hello',
    protocol,
    chreodeVersion: deps.chreodeVersion,
    pid: deps.pid,
    knows: KNOWN_REASONS
  });
  const answer = await within(Promise.race([first, halt]), HELLO_LIMIT_MS, deps);
  return answer === TIMED_OUT || answer === HALTED ? null : answer;
}

export async function connectScheduler(deps: ClientDeps, opts: ConnectOptions): Promise<Connected> {
  const signal = opts.signal ?? null;
  const stopped = (): boolean => signal?.aborted === true || (opts.stopped?.() ?? false);
  const halt: Halt = aborted(signal).then(() => HALTED);
  const socket = schedulerPaths(deps.env).socket;
  let retiringTold = false;
  let replacing = false;
  if (stopped()) throw unwanted('not-running');
  for (;;) {
    const reached = await connectOnce(deps, socket, halt);
    if (stopped() || reached === HALTED) {
      if (reached !== HALTED) reached?.close();
      throw unwanted('not-running');
    }
    let channel = reached;
    if (channel === null) {
      if (!opts.start) throw new SchedulerUnavailable('not-running', 'it is not running');
      channel = await startAndConnect(deps, stopped, halt);
    }
    let answer = await hello(deps, channel, halt);
    if (
      opts.start &&
      !stopped() &&
      answer?.type === 'welcome' &&
      isOlder(answer.chreodeVersion, deps.chreodeVersion)
    ) {
      // The newest version used on the machine runs its scheduler. Every released scheduler
      // finishes its work and exits when a client says hello with a later protocol.
      replacing = true;
      answer = await hello(deps, channel, halt, PROTOCOL + 1);
    }
    if (stopped()) {
      channel.close();
      throw unwanted('no-hello');
    }
    if (answer !== null && answer.type === 'welcome') return { channel, welcome: answer };
    channel.close();
    if (answer === null || answer.type !== 'retiring') {
      throw new SchedulerUnavailable('no-hello', 'it did not answer within 5 s');
    }
    if (!opts.start) throw new SchedulerUnavailable('retiring', 'it is retiring');
    if (!retiringTold) {
      retiringTold = true;
      opts.onRetiring?.(RETIRING_LINE);
    }
    await Promise.race([deps.sleep(replacing ? UPGRADE_RETRY_MS : RETIRING_RETRY_MS), halt]);
    if (stopped()) throw unwanted('retiring');
    if (deps.now() >= opts.deadline) {
      throw new SchedulerUnavailable('retiring', 'it was still retiring after the wait limit');
    }
  }
}
