import type { ProtectFlags } from '../cli.js';
import type { InstallDeps } from './deps.js';

export const MEMORY_ROOT = '/repo';

export interface MemoryInstall {
  deps: InstallDeps;
  /** Absolute path to text. writeFile updates it. */
  files: Map<string, string>;
  /** Absolute paths, in the order written. */
  writes: string[];
  /** Every line given to log. */
  lines: string[];
  /** The flags of every protect call. */
  protectCalls: ProtectFlags[];
}

/** `files` is keyed by path relative to MEMORY_ROOT. `overrides` replace single dependencies. */
export function memoryInstall(
  files: Record<string, string> = {},
  overrides?: Partial<InstallDeps>
): MemoryInstall {
  const map = new Map<string, string>(
    Object.entries(files).map(([path, text]) => [`${MEMORY_ROOT}/${path}`, text])
  );
  const writes: string[] = [];
  const lines: string[] = [];
  const protectCalls: ProtectFlags[] = [];
  const deps: InstallDeps = {
    root: async () => MEMORY_ROOT,
    readFile: async (path) => map.get(path) ?? null,
    writeFile: async (path, text) => {
      map.set(path, text);
      writes.push(path);
    },
    listDir: async (path) => {
      const prefix = path.endsWith('/') ? path : `${path}/`;
      return [...map.keys()]
        .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map((key) => key.slice(prefix.length))
        .sort();
    },
    loadMediate: async () => [],
    analyse: () => ({ kind: 'clear' }),
    protect: async (flags) => {
      protectCalls.push(flags);
      return 0;
    },
    log: (line) => {
      lines.push(line);
    },
    ...overrides
  };
  return { deps, files: map, writes, lines, protectCalls };
}
