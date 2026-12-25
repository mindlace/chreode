import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeExec, type Response } from '../../test/support/fake-exec.js';
import { localCorrections } from './corrections.js';

describe('localCorrections', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chreode-corrections-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const corrections = (landed: Response = new Error('no such path')) =>
    localCorrections(
      'main',
      fakeExec({
        'git rev-parse --path-format=absolute --git-common-dir': `${dir}\n`,
        'git show origin/main:chreode.deps.json': landed
      }).exec
    );

  it('keeps what is added', () => {
    expect(corrections().read()).toEqual({});
    corrections().add({ test: ['a'] });
    corrections().add({ test: ['b'], lint: ['c'] });
    expect(corrections().read()).toEqual({ lint: ['c'], test: ['a', 'b'] });
  });

  it('drops what the base branch already has', () => {
    corrections().add({ test: ['a', 'b'], lint: ['c'] });
    const landed = JSON.stringify({ version: 1, steps: { test: ['a'], lint: ['c', 'd'] } });
    expect(corrections(landed).read()).toEqual({ test: ['b'] });
  });

  it('starts over from a file it cannot read', () => {
    writeFileSync(join(dir, 'chreode-corrections.json'), '{');
    expect(corrections().read()).toEqual({});
  });
});
