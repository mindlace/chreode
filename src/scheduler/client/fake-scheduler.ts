import type { Release } from '../../lock/machine-lock.js';
import type { SchedulerPaths } from '../contract/paths.js';
import type { ClientMessage, SchedulerMessage } from '../contract/protocol.js';
import type { ClientDeps } from './deps.js';
import type { Channel, Transport } from './transport.js';

export interface FakeConnection {
  received: ClientMessage[];
  closedByClient: boolean;
  send(message: SchedulerMessage): void;
  drop(): void;
  /** Makes the client's next send on this connection throw, recording and delivering nothing. */
  failNextSend(error?: Error): void;
}

export interface FakeScheduler {
  transport: Transport;
  listening: boolean;
  connectCalls: string[];
  connections: FakeConnection[];
  last(): FakeConnection;
  respond: (message: ClientMessage, conn: FakeConnection) => void;
}

export const WELCOME: Extract<SchedulerMessage, { type: 'welcome' }> = {
  type: 'welcome',
  protocol: 1,
  chreodeVersion: '0.0.0-test',
  schedulerPid: 4242
};

export function fakeScheduler(opts: { listening?: boolean } = {}): FakeScheduler {
  const scheduler: FakeScheduler = {
    listening: opts.listening ?? true,
    connectCalls: [],
    connections: [],
    last() {
      const conn = scheduler.connections[scheduler.connections.length - 1];
      if (conn === undefined) throw new Error('the fake scheduler has no connection');
      return conn;
    },
    respond(message, conn) {
      if (message.type === 'hello') conn.send(WELCOME);
    },
    transport: {
      connect(socketPath) {
        scheduler.connectCalls.push(socketPath);
        if (!scheduler.listening) return Promise.reject(new Error('connect ECONNREFUSED'));
        return Promise.resolve(open());
      }
    }
  };

  function open(): Channel {
    const messageListeners: Array<(message: SchedulerMessage) => void> = [];
    const closeListeners: Array<() => void> = [];
    let closed = false;
    let failure: Error | null = null;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      for (const fn of closeListeners) fn();
    };
    const conn: FakeConnection = {
      received: [],
      closedByClient: false,
      send(message) {
        if (closed) return;
        for (const fn of messageListeners) fn(message);
      },
      drop: finish,
      failNextSend(error = new Error('write EPIPE')) {
        failure = error;
      }
    };
    scheduler.connections.push(conn);
    return {
      send(message) {
        if (failure !== null) {
          const thrown = failure;
          failure = null;
          throw thrown;
        }
        if (closed) return;
        conn.received.push(message);
        scheduler.respond(message, conn);
      },
      onMessage(fn) {
        messageListeners.push(fn);
      },
      onClose(fn) {
        closeListeners.push(fn);
      },
      close() {
        if (closed) return;
        conn.closedByClient = true;
        finish();
      }
    };
  }

  return scheduler;
}

export interface ManualClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  advance(ms: number): Promise<void>;
}

export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function manualClock(): ManualClock {
  let time = 0;
  const sleeps: Array<{ due: number; resolve: () => void }> = [];
  return {
    now: () => time,
    sleep(ms) {
      return new Promise<void>((resolve) => {
        sleeps.push({ due: time + ms, resolve });
      });
    },
    async advance(ms) {
      const target = time + ms;
      for (;;) {
        let next = -1;
        for (let i = 0; i < sleeps.length; i++) {
          if (sleeps[i].due <= target && (next === -1 || sleeps[i].due < sleeps[next].due))
            next = i;
        }
        if (next === -1) break;
        const [sleep] = sleeps.splice(next, 1);
        time = Math.max(time, sleep.due);
        sleep.resolve();
        await flush();
      }
      time = target;
      await flush();
    }
  };
}

export interface TestDeps extends ClientDeps {
  logs: string[];
  waits: (string | null)[];
  spawned: SchedulerPaths[];
  locks: { path: string; acquired: number; released: number }[];
}

export function testDeps(
  scheduler: FakeScheduler,
  clock: ManualClock,
  over: Partial<ClientDeps> = {}
): TestDeps {
  const logs: string[] = [];
  const waits: (string | null)[] = [];
  const spawned: SchedulerPaths[] = [];
  const locks: TestDeps['locks'] = [];
  let ids = 0;
  return {
    env: { CHREODE_SCHEDULER_DIR: '/tmp/s' },
    log: (m) => logs.push(m),
    onWait: (text) => waits.push(text),
    maxWaitMs: 3_600_000,
    signal: null,
    transport: scheduler.transport,
    spawnScheduler: (paths) => {
      spawned.push(paths);
    },
    lock: (path) => {
      let entry = locks.find((l) => l.path === path);
      if (entry === undefined) {
        entry = { path, acquired: 0, released: 0 };
        locks.push(entry);
      }
      const counts = entry;
      return {
        acquire: (): Promise<Release> => {
          counts.acquired++;
          return Promise.resolve(() => {
            counts.released++;
            return Promise.resolve();
          });
        }
      };
    },
    now: () => clock.now(),
    sleep: (ms) => clock.sleep(ms),
    newId: () => `r${++ids}`,
    pid: 100,
    chreodeVersion: '9.9.9',
    ...over,
    logs,
    waits,
    spawned,
    locks
  };
}
