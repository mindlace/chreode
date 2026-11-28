import type { LogDeps } from './deps.js';

export interface MemoryFs {
  fs: LogDeps['fs'];
  files: Map<string, string>;
  dirs: Set<string>;
  failWrites: Error | null;
}

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), {
    code: 'ENOENT'
  });
}

function split(path: string): { dir: string; base: string } {
  const i = path.lastIndexOf('/');
  return { dir: i <= 0 ? '/' : path.slice(0, i), base: path.slice(i + 1) };
}

export function memoryFs(seed: Record<string, string> = {}): MemoryFs {
  const files = new Map<string, string>(Object.entries(seed));
  const dirs = new Set<string>();
  const state: MemoryFs = {
    files,
    dirs,
    failWrites: null,
    fs: {
      appendFileSync: ((path: string, data: string) => {
        if (state.failWrites) throw state.failWrites;
        files.set(path, (files.get(path) ?? '') + data);
      }) as LogDeps['fs']['appendFileSync'],
      mkdirSync: ((path: string) => {
        if (state.failWrites) throw state.failWrites;
        dirs.add(path);
        return undefined;
      }) as LogDeps['fs']['mkdirSync'],
      readdirSync: ((dir: string) => {
        const names: string[] = [];
        for (const path of files.keys()) {
          const p = split(path);
          if (p.dir === dir) names.push(p.base);
        }
        if (names.length === 0 && !dirs.has(dir)) throw enoent(dir);
        return names;
      }) as unknown as LogDeps['fs']['readdirSync'],
      readFileSync: ((path: string) => {
        const text = files.get(path);
        if (text === undefined) throw enoent(path);
        return text;
      }) as unknown as LogDeps['fs']['readFileSync']
    }
  };
  return state;
}
