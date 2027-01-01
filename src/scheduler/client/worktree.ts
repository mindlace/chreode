import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * The nearest directory at or above `cwd` that holds a `.git` entry (a file in a linked worktree),
 * or `cwd` itself when there is none or it cannot be told. It never throws.
 */
export function worktreeRoot(cwd: string, exists: (path: string) => boolean = existsSync): string {
  try {
    let dir = resolve(cwd);
    for (;;) {
      if (exists(join(dir, '.git'))) return dir;
      const parent = dirname(dir);
      if (parent === dir) return cwd;
      dir = parent;
    }
  } catch {
    return cwd;
  }
}
