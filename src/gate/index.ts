import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { GateOptions } from '../scheduler/contract/env.js';
import { runGate } from './run.js';

export type { GateOptions };
export { workers } from './workers.js';

export function gate(options: GateOptions): void {
  runGate(options, {
    env: process.env,
    platform: process.platform,
    argv: process.argv,
    pid: process.pid,
    cwd: process.cwd(),
    execPath: process.execPath,
    helperPath: fileURLToPath(new URL('./helper.js', import.meta.url)),
    spawnSync,
    warn: (text) => {
      process.stderr.write(`${text}\n`);
    }
  });
}
