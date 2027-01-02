import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileLock } from '../../lock/machine-lock.js';
import { fakeHistory, fakePolicy, fakeProbe, memoryLog } from '../contract/fakes.js';
import { IDLE_EXIT_MS, PROTOCOL, schedulerPaths } from '../contract/index.js';
import { prefixCoreErrors, startDaemon } from './shell.js';
import type { DaemonDeps } from './types.js';

let dir: string | null = null;

afterEach(() => {
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

/** Tracks how a startDaemon promise ended, so a polling loop can stop and fail clearly. */
function track(done: Promise<number>): { code: number | null; failure: unknown } {
  const state: { code: number | null; failure: unknown } = { code: null, failure: null };
  done.then(
    (code) => {
      state.code = code;
    },
    (err: unknown) => {
      state.failure = err ?? new Error('startDaemon rejected');
    }
  );
  return state;
}

function connectWhenListening(
  path: string,
  ended: { code: number | null; failure: unknown },
  options: { allowHalfOpen?: boolean } = {}
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      if (ended.code !== null || ended.failure !== null) {
        reject(
          new Error(
            `startDaemon ended before a client could connect: ${
              ended.failure !== null ? String(ended.failure) : `resolved ${ended.code}`
            }`
          )
        );
        return;
      }
      const socket = createConnection({ path, ...options });
      socket.once('connect', () => resolve(socket));
      socket.once('error', (err: NodeJS.ErrnoException) => {
        socket.destroy();
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTSOCK')
          setImmediate(attempt);
        else reject(err);
      });
    };
    attempt();
  });
}

function lineReader(socket: Socket): () => Promise<unknown> {
  let buffer = '';
  const waiting: ((line: string) => void)[] = [];
  const lines: string[] = [];
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      const w = waiting.shift();
      if (w) w(line);
      else lines.push(line);
    }
  });
  return () =>
    new Promise<unknown>((resolve) => {
      const ready = lines.shift();
      if (ready !== undefined) resolve(JSON.parse(ready));
      else waiting.push((l) => resolve(JSON.parse(l)));
    });
}

function fakes() {
  return {
    policy: fakePolicy(() => ({})),
    probe: fakeProbe({}),
    loadHistory: () => fakeHistory({}),
    readTelemetry: () => [],
    setTimer: () => ({ cancel: () => {} })
  };
}

function hello(protocol: number): string {
  return JSON.stringify({ type: 'hello', protocol, chreodeVersion: 'test', pid: process.pid });
}

describe('startDaemon', () => {
  it('serves a client over a unix socket and exits idle through the one path', async () => {
    dir = mkdtempSync(join(tmpdir(), 'chreode-sched-'));
    const env = { CHREODE_SCHEDULER_DIR: dir };
    expect(schedulerPaths(env).schedulerEnabled).toBe(true);
    writeFileSync(join(dir, 'sock'), 'stale');
    const log = memoryLog();
    const errors: string[] = [];
    let clock = 1_000_000;
    const timers: { fn: () => void; ms: number }[] = [];
    const done = startDaemon(env, {
      policy: fakePolicy(() => ({})),
      probe: fakeProbe({}),
      log,
      loadHistory: () => fakeHistory({}),
      readTelemetry: () => [],
      error: (m) => errors.push(m),
      now: () => clock,
      setTimer: (fn, ms) => {
        const entry = { fn, ms };
        timers.push(entry);
        return { cancel: () => {} };
      }
    });
    const ended = track(done);

    const client = await connectWhenListening(join(dir, 'sock'), ended);
    const next = lineReader(client);
    client.write(
      JSON.stringify({
        type: 'hello',
        protocol: PROTOCOL,
        chreodeVersion: 'test',
        pid: process.pid
      }) + '\n'
    );
    expect(await next()).toMatchObject({ type: 'welcome', protocol: PROTOCOL });
    client.write(JSON.stringify({ type: 'status' }) + '\n');
    expect(await next()).toMatchObject({ type: 'status', status: { running: [], waiting: [] } });

    expect(statSync(join(dir, 'sock')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(log.records[0]).toMatchObject({
      type: 'scheduler-start',
      schedulerPid: process.pid,
      params: {}
    });

    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    client.end();
    await closed;
    while (ended.code === null && ended.failure === null) {
      // Only the live idle check is called; each call arms the next one. The clock advances
      // every pass, so the check fires whichever side saw the socket close first.
      clock += IDLE_EXIT_MS;
      timers
        .filter((x) => x.ms === 5000)
        .at(-1)
        ?.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(ended.failure).toBeNull();
    expect(ended.code).toBe(0);
    expect(log.records.at(-1)).toMatchObject({ type: 'scheduler-stop', reason: 'idle' });
    expect(existsSync(join(dir, 'sock'))).toBe(false);
    const release = await fileLock({
      label: 't',
      lockPath: join(dir, 'leader.lock'),
      maxWaitMs: 0,
      log: () => {}
    }).acquire();
    await release();
    expect(errors).toEqual([]);
  });

  it("the machine's own scheduler stays up when idle", async () => {
    dir = mkdtempSync(join(tmpdir(), 'chreode-sched-'));
    const env = { CHREODE_SCHEDULER_DIR: dir };
    const delays: number[] = [];
    const done = startDaemon(env, {
      ...fakes(),
      paths: { ...schedulerPaths(env), idleExit: false },
      setTimer: (_fn, ms) => {
        delays.push(ms);
        return { cancel: () => {} };
      }
    });
    const client = await connectWhenListening(join(dir, 'sock'), track(done));
    const next = lineReader(client);
    client.write(hello(PROTOCOL) + '\n');
    expect(await next()).toMatchObject({ type: 'welcome' });
    expect(delays).not.toContain(5000);
    client.write(hello(PROTOCOL + 1) + '\n');
    expect(await done).toBe(0);
  });

  it('destroys a client socket that stays open after the core stops', async () => {
    dir = mkdtempSync(join(tmpdir(), 'chreode-sched-'));
    const env = { CHREODE_SCHEDULER_DIR: dir };
    const errors: string[] = [];
    const done = startDaemon(env, {
      ...fakes(),
      error: (m) => errors.push(m)
    });
    const ended = track(done);
    const keeper = await connectWhenListening(join(dir, 'sock'), ended, { allowHalfOpen: true });
    const next = lineReader(keeper);
    keeper.write(hello(PROTOCOL) + '\n');
    expect(await next()).toMatchObject({ type: 'welcome' });
    // A newer client retires the core; the connection without a request does not hold it.
    const newer = await connectWhenListening(join(dir, 'sock'), ended);
    newer.on('error', () => {});
    newer.write(hello(PROTOCOL + 1) + '\n');
    expect(await done).toBe(0);
    // The keeper never ended its side. A write reaches a destroyed socket as a reset, and a
    // half-closed one as nothing at all.
    const reset = new Promise<void>((resolve) => keeper.once('close', () => resolve()));
    keeper.on('error', () => {});
    keeper.write('x\n');
    await reset;
    expect(errors).toEqual([]);
  });

  it('resolves 1 with one line and leaves the winner socket when the lock is held', async () => {
    dir = mkdtempSync(join(tmpdir(), 'chreode-sched-'));
    const env = { CHREODE_SCHEDULER_DIR: dir };
    const winner = await fileLock({
      label: 't',
      lockPath: join(dir, 'leader.lock'),
      maxWaitMs: 0,
      log: () => {}
    }).acquire();
    try {
      writeFileSync(join(dir, 'sock'), 'winner');
      const log = memoryLog();
      const errors: string[] = [];
      const code = await startDaemon(env, { ...fakes(), log, error: (m) => errors.push(m) });
      expect(code).toBe(1);
      expect(errors).toEqual([expect.stringMatching(/^\[chreode\] /)]);
      expect(existsSync(join(dir, 'sock'))).toBe(true);
      expect(log.records.some((r) => r.type === 'scheduler-start')).toBe(false);
    } finally {
      await winner();
    }
  });

  it('cleans up and resolves 1 with one line when starting the core throws', async () => {
    const setups: {
      name: string;
      message: string;
      make: (clock: () => number) => Partial<DaemonDeps>;
    }[] = [
      {
        // Step 6: the scheduler-start record cannot be written.
        name: 'step 6',
        message: 'disk full',
        make: () => {
          const log = memoryLog();
          log.append = () => {
            throw new Error('disk full');
          };
          return { log };
        }
      },
      {
        // Step 7: the history cannot be loaded.
        name: 'step 7, loadHistory throws',
        message: 'history gone',
        make: () => ({
          loadHistory: () => {
            throw new Error('history gone');
          }
        })
      },
      {
        // Step 7: loading works, then the core's ready call reads the clock and throws.
        name: 'step 7, ready throws',
        message: 'clock broke',
        make: (clock) => {
          let loaded = false;
          return {
            loadHistory: () => {
              loaded = true;
              return fakeHistory({});
            },
            now: () => {
              if (loaded) throw new Error('clock broke');
              return clock();
            }
          };
        }
      }
    ];
    for (const setup of setups) {
      dir = mkdtempSync(join(tmpdir(), 'chreode-sched-'));
      const env = { CHREODE_SCHEDULER_DIR: dir };
      const errors: string[] = [];
      let clock = 1_000_000;
      const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
      const listeners = [process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')];
      const done = startDaemon(env, {
        ...fakes(),
        now: () => clock,
        setTimer: (fn, ms) => {
          const entry = { fn, ms, cancelled: false };
          timers.push(entry);
          return {
            cancel: () => {
              entry.cancelled = true;
            }
          };
        },
        ...setup.make(() => clock),
        error: (m) => errors.push(m)
      });
      const ended = track(done);
      while (ended.code === null && ended.failure === null) {
        // A start that wrongly succeeds is walked to its idle exit, so the test fails on the
        // assertions below instead of waiting for the runner's timeout.
        clock += IDLE_EXIT_MS;
        timers
          .filter((t) => t.ms === 5000 && !t.cancelled)
          .at(-1)
          ?.fn();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(ended.failure, setup.name).toBeNull();
      expect(ended.code, setup.name).toBe(1);
      expect(errors, setup.name).toEqual([
        expect.stringMatching(new RegExp(`^\\[chreode\\] .*${setup.message}`))
      ]);
      expect(existsSync(join(dir, 'sock')), setup.name).toBe(false);
      expect(
        [process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')],
        setup.name
      ).toEqual(listeners);
      const release = await fileLock({
        label: 't',
        lockPath: join(dir, 'leader.lock'),
        maxWaitMs: 0,
        log: () => {}
      }).acquire();
      await release();
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('prefixes the lines the core reports', () => {
    const lines: string[] = [];
    prefixCoreErrors((m) => lines.push(m))('policy failed: boom');
    expect(lines).toEqual(['[chreode] scheduler: policy failed: boom']);
  });

  it('resolves 1 and prints one line when the scheduler is disabled', async () => {
    const errors: string[] = [];
    const code = await startDaemon({ CHREODE_NO_SCHEDULER: '1' }, { error: (m) => errors.push(m) });
    expect(code).toBe(1);
    expect(errors).toEqual([expect.stringMatching(/^\[chreode\] /)]);
  });
});
