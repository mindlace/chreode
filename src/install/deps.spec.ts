import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDeps } from './deps.js';

// Automocked: no test here touches the real filesystem.
vi.mock('node:fs/promises');

const fsError = (code: string) => Object.assign(new Error(code), { code });

describe('resolveDeps defaults', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('reads a missing file as null', async () => {
    vi.mocked(readFile).mockRejectedValue(fsError('ENOENT'));
    expect(await resolveDeps().readFile('/repo/.claude/settings.json')).toBeNull();
  });

  it('rejects for any other read error', async () => {
    vi.mocked(readFile).mockRejectedValue(fsError('EACCES'));
    await expect(resolveDeps().readFile('/repo/package.json')).rejects.toThrow('EACCES');
  });

  it('creates the parent directory before it writes', async () => {
    await resolveDeps().writeFile('/repo/.claude/settings.json', '{}\n');
    expect(mkdir).toHaveBeenCalledWith('/repo/.claude', { recursive: true });
    expect(vi.mocked(writeFile).mock.calls[0]?.slice(0, 2)).toEqual([
      '/repo/.claude/settings.json',
      '{}\n'
    ]);
    expect(vi.mocked(mkdir).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(writeFile).mock.invocationCallOrder[0]!
    );
  });

  it('lets an override replace a default', () => {
    const log = vi.fn();
    expect(resolveDeps({ log }).log).toBe(log);
  });
});
