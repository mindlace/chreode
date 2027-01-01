import { describe, expect, it } from 'vitest';
import { worktreeRoot } from './worktree.js';

const holding =
  (...roots: string[]) =>
  (path: string) =>
    roots.some((root) => path === `${root}/.git`);

describe('worktreeRoot', () => {
  it('is the nearest directory at or above that holds .git', () => {
    const exists = holding('/repo', '/repo/.claude/worktrees/x');
    expect(worktreeRoot('/repo', exists)).toBe('/repo');
    expect(worktreeRoot('/repo/packages/app', exists)).toBe('/repo');
    expect(worktreeRoot('/repo/.claude/worktrees/x/src', exists)).toBe('/repo/.claude/worktrees/x');
  });

  it('is the directory itself when nothing above holds .git, or it cannot be told', () => {
    expect(worktreeRoot('/tmp/x', holding())).toBe('/tmp/x');
    const failing = (): boolean => {
      throw new Error('denied');
    };
    expect(worktreeRoot('/tmp/x', failing)).toBe('/tmp/x');
  });
});
