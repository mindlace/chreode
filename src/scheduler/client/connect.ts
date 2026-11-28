import { schedulerPaths } from '../contract/paths.js';
import { PROTOCOL, type SchedulerMessage } from '../contract/protocol.js';
import type { ClientDeps } from './deps.js';
import { TIMED_OUT, within } from './timing.js';
import type { Channel } from './transport.js';

export const CONNECT_RETRY_MS = 100;
export const START_LIMIT_MS = 10_000;
export const HELLO_LIMIT_MS = 5_000;
export const RETIRING_RETRY_MS = 2_000;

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

async function tryConnect(deps: ClientDeps, socket: string): Promise<Channel | null> {
  try {
    return await deps.transport.connect(socket);
  } catch {
    return null;
  }
}

async function startAndConnect(deps: ClientDeps): Promise<Channel> {
  const paths = schedulerPaths(deps.env);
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
      if (stop) return null;
      const channel = await tryConnect(deps, paths.socket);
      if (channel !== null) return channel;
    }
    return null;
  })();
  const result = await within(retrying, START_LIMIT_MS, deps);
  stop = true;
  if (result === TIMED_OUT || result === null) {
    throw new SchedulerUnavailable('no-start', 'it did not start within 10 s');
  }
  return result;
}

async function hello(deps: ClientDeps, channel: Channel): Promise<SchedulerMessage | null> {
  const first = new Promise<SchedulerMessage | null>((resolve) => {
    channel.onMessage((message) => resolve(message));
    channel.onClose(() => resolve(null));
  });
  channel.send({
    type: 'hello',
    protocol: PROTOCOL,
    chreodeVersion: deps.chreodeVersion,
    pid: deps.pid
  });
  const answer = await within(first, HELLO_LIMIT_MS, deps);
  return answer === TIMED_OUT ? null : answer;
}

export async function connectScheduler(
  deps: ClientDeps,
  opts: { start: boolean; deadline: number }
): Promise<Connected> {
  const socket = schedulerPaths(deps.env).socket;
  for (;;) {
    let channel = await tryConnect(deps, socket);
    if (channel === null) {
      if (!opts.start) throw new SchedulerUnavailable('not-running', 'it is not running');
      channel = await startAndConnect(deps);
    }
    const answer = await hello(deps, channel);
    if (answer !== null && answer.type === 'welcome') return { channel, welcome: answer };
    channel.close();
    if (answer === null || answer.type !== 'retiring') {
      throw new SchedulerUnavailable('no-hello', 'it did not answer within 5 s');
    }
    if (!opts.start) throw new SchedulerUnavailable('retiring', 'it is retiring');
    await deps.sleep(RETIRING_RETRY_MS);
    if (deps.now() >= opts.deadline) {
      throw new SchedulerUnavailable('retiring', 'it was still retiring after the wait limit');
    }
  }
}
