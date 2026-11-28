import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { JobSpec } from '../scheduler/contract/index.js';
import { makeSpawnRunner } from './spawn-runner.js';

type Spawn = typeof import('node:child_process').spawn;

const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
  kind: 'signoff',
  cwd: '/repo',
  argv: ['--full'],
  head: 'abc',
  env: { A: '1' },
  ...over
});

function fakeChild(pid: number | undefined, unref: () => void = () => {}) {
  return Object.assign(new EventEmitter(), { pid, unref });
}

function fakeSpawn(child: ReturnType<typeof fakeChild>) {
  const calls: unknown[][] = [];
  const spawn = ((...a: unknown[]) => {
    calls.push(a);
    return child;
  }) as unknown as Spawn;
  return { calls, spawn };
}

describe('makeSpawnRunner', () => {
  it('starts the runner detached with the job id, cwd, env and output descriptor', () => {
    const { calls, spawn } = fakeSpawn(fakeChild(77));
    expect(makeSpawnRunner(spawn, '/x/runner.js')('aaaaaaaa', spec(), 9)).toBe(77);
    expect(calls).toEqual([
      [
        process.execPath,
        ['/x/runner.js', 'aaaaaaaa'],
        {
          detached: true,
          cwd: '/repo',
          env: { A: '1', CHREODE_JOB: 'aaaaaaaa' },
          stdio: ['ignore', 9, 9]
        }
      ]
    ]);
  });

  it('unrefs the child', () => {
    let unrefs = 0;
    const { spawn } = fakeSpawn(
      fakeChild(77, () => {
        unrefs++;
      })
    );
    makeSpawnRunner(spawn, '/x/runner.js')('aaaaaaaa', spec(), 9);
    expect(unrefs).toBe(1);
  });

  it('throws when the child has no pid', () => {
    const child = fakeChild(undefined);
    const { spawn } = fakeSpawn(child);
    expect(() => makeSpawnRunner(spawn, '/x/runner.js')('aaaaaaaa', spec(), 9)).toThrow(
      new Error('could not start the job runner')
    );
    // Node emits 'error' on a child that could not start; nobody else listens.
    expect(() => child.emit('error', new Error('spawn ENOENT'))).not.toThrow();
  });

  it('defaults the entry to runner.js beside the module', () => {
    const { calls, spawn } = fakeSpawn(fakeChild(77));
    makeSpawnRunner(spawn)('aaaaaaaa', spec(), 9);
    expect((calls[0][1] as string[])[0]).toMatch(/\/jobs\/runner\.js$/);
  });
});
