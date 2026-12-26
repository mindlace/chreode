import { spawn as nodeSpawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ENV } from '../contract/env.js';
import type { SchedulerPaths } from '../contract/paths.js';

export interface SpawnIo {
  mkdir(dir: string): void;
  openAppend(file: string): number;
  spawn(
    file: string,
    args: string[],
    options: {
      detached: true;
      cwd: string;
      env: NodeJS.ProcessEnv;
      stdio: ['ignore', number, number];
    }
  ): { on(event: 'error', fn: (err: Error) => void): unknown; unref(): void };
  close(fd: number): void;
  execPath: string;
  entry: string;
}

function realIo(): SpawnIo {
  return {
    mkdir: (dir) => void mkdirSync(dir, { recursive: true }),
    openAppend: (file) => openSync(file, 'a'),
    spawn: (file, args, options) => nodeSpawn(file, args, options),
    close: (fd) => closeSync(fd),
    execPath: process.execPath,
    entry: fileURLToPath(new URL('../main.js', import.meta.url))
  };
}

/** Starts the scheduler as a detached process that outlives the caller. */
export function startScheduler(
  paths: SchedulerPaths,
  env: NodeJS.ProcessEnv,
  io: Partial<SpawnIo> = {}
): void {
  const defined = Object.fromEntries(Object.entries(io).filter(([, v]) => v !== undefined));
  const real: SpawnIo = { ...realIo(), ...defined };
  const childEnv = { ...env };
  delete childEnv[ENV.grant];
  delete childEnv[ENV.telemetry];
  delete childEnv[ENV.job];
  delete childEnv[ENV.cores];

  real.mkdir(paths.dir);
  const fd = real.openAppend(paths.daemonLog);
  try {
    const child = real.spawn(real.execPath, [real.entry], {
      detached: true,
      cwd: paths.dir,
      env: childEnv,
      stdio: ['ignore', fd, fd]
    });
    child.on('error', () => {});
    child.unref();
  } finally {
    real.close(fd);
  }
}
