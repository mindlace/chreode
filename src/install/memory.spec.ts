import { describe, expect, it } from 'vitest';
import { MEMORY_ROOT, memoryInstall } from './memory.js';

describe('memoryInstall', () => {
  it('serves the files under the root and records writes in order', async () => {
    const m = memoryInstall({ 'package.json': '{}', 'src/a.ts': '' });
    expect(MEMORY_ROOT).toBe('/repo');
    expect(await m.deps.root()).toBe('/repo');
    expect(await m.deps.readFile('/repo/package.json')).toBe('{}');
    expect(await m.deps.readFile('/repo/none.json')).toBeNull();
    expect(await m.deps.listDir('/repo')).toEqual(['package.json']);
    await m.deps.writeFile('/repo/.claude/settings.json', 'x');
    expect(m.files.get('/repo/.claude/settings.json')).toBe('x');
    expect(m.writes).toEqual(['/repo/.claude/settings.json']);
  });

  it('has quiet defaults and takes overrides', async () => {
    const m = memoryInstall(
      {},
      { loadMediate: async () => [{ match: 'tsc', use: 'npm run typecheck' }] }
    );
    m.deps.log('a');
    expect(m.lines).toEqual(['a']);
    expect(m.deps.analyse('tsc', [])).toEqual({ kind: 'clear' });
    expect(await m.deps.protect({ repo: 'o/n' })).toBe(0);
    expect(m.protectCalls).toEqual([{ repo: 'o/n' }]);
    expect(await m.deps.loadMediate()).toHaveLength(1);
  });
});
