import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { ProtectFlags } from '../cli.js';
import { repoConfigLoader } from '../config/repo.js';
import type { MediatedCommand } from '../config/types.js';
import { runProtect } from '../github/protect.js';
import { parseRepo } from '../github/status.js';
import { analyseScript } from '../hook/index.js';
import { defaultExec } from '../run/exec.js';

/** Every side effect the install commands have, injected so they run without the real machine. */
export interface InstallDeps {
  root: () => Promise<string>;
  readFile: (path: string) => Promise<string | null>;
  writeFile: (path: string, text: string) => Promise<void>;
  listDir: (path: string) => Promise<string[]>;
  loadMediate: (config?: string) => Promise<MediatedCommand[]>;
  analyse: typeof analyseScript;
  protect: (flags: ProtectFlags) => Promise<number>;
  log: (line: string) => void;
}

export function resolveDeps(overrides?: Partial<InstallDeps>): InstallDeps {
  // repoConfigLoader changes directory after it resolves the flag, so a relative flag is made
  // absolute once, at first use, and every default that loads the config reuses that path.
  const absolute = new Map<string, string>();
  const configPath = (flag: string | undefined): string | undefined => {
    if (!flag) return flag;
    let resolved = absolute.get(flag);
    if (resolved === undefined) {
      resolved = resolve(flag);
      absolute.set(flag, resolved);
    }
    return resolved;
  };
  return {
    root: async () => defaultExec('git', ['rev-parse', '--show-toplevel']).trim(),
    readFile: async (path) => {
      try {
        return await readFile(path, 'utf8');
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return null;
        throw error;
      }
    },
    writeFile: async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    },
    listDir: (path) => readdir(path),
    loadMediate: async (config) => (await repoConfigLoader(configPath(config))()).mediate,
    analyse: analyseScript,
    protect: async (flags) =>
      runProtect(await repoConfigLoader(configPath(flags.config))(), {
        dryRun: flags.dryRun === true,
        repo: flags.repo ? parseRepo(flags.repo) : null
      }),
    log: (line) => console.log(line),
    ...overrides
  };
}
