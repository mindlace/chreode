import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';
import type { JobsDeps } from './deps.js';

type Spawn = typeof import('node:child_process').spawn;

export function makeSpawnRunner(spawn: Spawn, entry?: string): JobsDeps['spawnRunner'] {
  return (id, spec, outputFd) => {
    const script = entry ?? fileURLToPath(new URL('./runner.js', import.meta.url));
    const child = spawn(process.execPath, [script, id], {
      detached: true,
      cwd: spec.cwd,
      env: { ...spec.env, CHREODE_JOB: id },
      stdio: ['ignore', outputFd, outputFd]
    });
    // A child that could not start emits 'error' later; unheard, it would end this process.
    child.on('error', () => {});
    child.unref();
    if (child.pid === undefined) throw new Error('could not start the job runner');
    return child.pid;
  };
}

export const defaultSpawnRunner: JobsDeps['spawnRunner'] = makeSpawnRunner(nodeSpawn);
