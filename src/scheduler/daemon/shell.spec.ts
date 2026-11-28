import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileLock } from '../../lock/machine-lock.js';
import { fakeHistory, fakePolicy, fakeProbe, memoryLog } from '../contract/fakes.js';
import { IDLE_EXIT_MS, PROTOCOL, schedulerPaths } from '../contract/index.js';
import { startDaemon } from './shell.js';

let dir: string | null = null;

afterEach(() => {
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function connectWhenListening(path: string): Promise<Socket> {
  return new Promise((resolve) => {
    const attempt = (): void => {
      const socket = createConnection(path);
      socket.once('connect', () => resolve(socket));
      socket.once('error', (err: NodeJS.ErrnoException) => {
        socket.destroy();
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTSOCK')
          setImmediate(attempt);
        else throw err;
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
    let settled: number | null = null;
    void done.then((code) => {
      settled = code;
    });

    const client = await connectWhenListening(join(dir, 'sock'));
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
    while (settled === null) {
      // Only the live idle check is called; each call arms the next one. The clock advances
      // every pass, so the check fires whichever side saw the socket close first.
      clock += IDLE_EXIT_MS;
      timers
        .filter((x) => x.ms === 5000)
        .at(-1)
        ?.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(settled).toBe(0);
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

  it('resolves 1 and prints one line when the scheduler is disabled', async () => {
    const errors: string[] = [];
    const code = await startDaemon({ CHREODE_NO_SCHEDULER: '1' }, { error: (m) => errors.push(m) });
    expect(code).toBe(1);
    expect(errors).toEqual([expect.stringMatching(/^\[chreode\] /)]);
  });
});
