import { describe, expect, it } from 'vitest';
import { memoryInstall } from './memory.js';
import { recordInstall } from './record.js';

const LOCK = '{"packages":{"":{}}}';
const EMPTY = '{\n  "version": 1,\n  "steps": {}\n}\n';

describe('recordInstall', () => {
  it('creates the findings file, and keeps prettier off it', async () => {
    const m = memoryInstall({
      'package-lock.json': LOCK,
      'package.json': '{"devDependencies":{"prettier":"3"}}'
    });
    expect(await recordInstall({}, m.deps)).toBe(true);
    expect(m.files.get('/repo/chreode.deps.json')).toBe(EMPTY);
    expect(m.files.get('/repo/.prettierignore')).toBe('chreode.deps.json\n');
  });

  it('appends to a .prettierignore, and changes nothing the second time', async () => {
    const m = memoryInstall({ 'package-lock.json': LOCK, '.prettierignore': 'dist' });
    await recordInstall({}, m.deps);
    expect(m.files.get('/repo/.prettierignore')).toBe('dist\nchreode.deps.json\n');
    const writes = m.writes.length;
    expect(await recordInstall({}, m.deps)).toBe(true);
    expect(m.writes).toHaveLength(writes);
  });

  it('writes no .prettierignore in a repo without prettier', async () => {
    const m = memoryInstall({ 'package-lock.json': LOCK, 'package.json': '{}' });
    await recordInstall({}, m.deps);
    expect(m.files.has('/repo/.prettierignore')).toBe(false);
  });

  it('--dry-run writes nothing', async () => {
    const m = memoryInstall({ 'package-lock.json': LOCK, '.prettierignore': '' });
    expect(await recordInstall({ dryRun: true }, m.deps)).toBe(true);
    expect(m.writes).toEqual([]);
    expect(m.lines).toHaveLength(2);
  });

  it('leaves a repo alone when it has no npm lockfile, or one recording cannot use', async () => {
    const none = memoryInstall({});
    expect(await recordInstall({}, none.deps)).toBe(false);
    const old = memoryInstall({ 'package-lock.json': '{}' });
    expect(await recordInstall({}, old.deps)).toBe(false);
    expect(old.lines.join()).toContain('lockfileVersion 2');
    expect([...none.writes, ...old.writes]).toEqual([]);
  });
});
