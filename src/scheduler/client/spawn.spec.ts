import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SchedulerPaths } from '../contract/paths.js';
import { startScheduler, type SpawnIo } from './spawn.js';

const paths = { dir: '/tmp/s', daemonLog: '/tmp/s/daemon.log' } as SchedulerPaths;

function fakeIo(over: Partial<SpawnIo> = {}): {
  io: Partial<SpawnIo>;
  calls: unknown[][];
  child: EventEmitter;
} {
  const calls: unknown[][] = [];
  const child = Object.assign(new EventEmitter(), {
    unref: () => void calls.push(['unref'])
  });
  const on = child.on.bind(child);
  child.on = (event: string | symbol, fn: (...args: unknown[]) => void) => {
    calls.push(['on', event]);
    return on(event, fn);
  };
  const io: Partial<SpawnIo> = {
    mkdir: (dir) => void calls.push(['mkdir', dir]),
    openAppend: (file) => {
      calls.push(['openAppend', file]);
      return 7;
    },
    spawn: (file, args, options) => {
      calls.push(['spawn', file, args, options]);
      return child;
    },
    close: (fd) => void calls.push(['close', fd]),
    execPath: '/usr/bin/node',
    entry: '/pkg/dist/scheduler/main.js',
    ...over
  };
  return { io, calls, child };
}

describe('startScheduler', () => {
  it('makes the directory, opens the log, starts the scheduler detached and lets go', () => {
    const env = {
      PATH: '/bin',
      CHREODE_GRANT: 'g1',
      CHREODE_TELEMETRY: '/t',
      CHREODE_JOB: 'j1',
      CHREODE_CORES: '5'
    };
    const { io, calls } = fakeIo();
    startScheduler(paths, env, io);
    expect(calls).toEqual([
      ['mkdir', '/tmp/s'],
      ['openAppend', '/tmp/s/daemon.log'],
      [
        'spawn',
        '/usr/bin/node',
        ['/pkg/dist/scheduler/main.js'],
        { detached: true, cwd: '/tmp/s', env: { PATH: '/bin' }, stdio: ['ignore', 7, 7] }
      ],
      ['on', 'error'],
      ['unref'],
      ['close', 7]
    ]);
    expect(env.CHREODE_GRANT).toBe('g1');
  });

  it('swallows an error event from a scheduler that could not be started', () => {
    const { io, child } = fakeIo();
    startScheduler(paths, {}, io);
    expect(() => child.emit('error', new Error('spawn ENOENT'))).not.toThrow();
  });

  it('finds main.js one directory above the client module', () => {
    const { io, calls } = fakeIo({ entry: undefined });
    startScheduler(paths, {}, io);
    const spawned = calls.find((c) => c[0] === 'spawn');
    const args = spawned?.[2] as string[];
    expect(args[0].endsWith(join('scheduler', 'main.js'))).toBe(true);
  });
});
