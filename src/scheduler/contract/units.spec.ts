import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeExec } from '../../../test/support/fake-exec.js';
import { repoId, variantOf } from './units.js';

const ORIGIN = 'git remote get-url origin';
const COMMON = 'git rev-parse --path-format=absolute --git-common-dir';

describe('repoId', () => {
  it.each([
    'git@github.com:mindlace/chreode.git',
    'git@github.com:mindlace/chreode',
    'https://github.com/mindlace/chreode.git',
    'https://github.com/mindlace/chreode',
    'ssh://git@github.com:22/mindlace/chreode.git',
    'https://github.com/mindlace/chreode/',
    'ssh://git@host:2222/mindlace/chreode.git',
    'https://host/mindlace/chreode/'
  ])('reads owner/name from %s', (url) => {
    expect(repoId(fakeExec({ [ORIGIN]: `${url}\n` }).exec)).toBe('mindlace/chreode');
  });

  it('with no origin, names the directory that holds the common git directory', () => {
    const { exec } = fakeExec({
      [ORIGIN]: new Error('no such remote'),
      [COMMON]: '/w/chreode/.git\n'
    });
    expect(repoId(exec)).toBe('chreode');
  });

  it('takes the last two parts of a path of three', () => {
    expect(repoId(fakeExec({ [ORIGIN]: 'https://github.com/group/sub/name\n' }).exec)).toBe(
      'sub/name'
    );
  });

  it.each(['backup:chreode.git', 'git@host:name.git', 'ssh://git@host:2222/name.git'])(
    'with an origin that has no owner part (%s), falls back the same way',
    (url) => {
      const { exec } = fakeExec({ [ORIGIN]: `${url}\n`, [COMMON]: '/w/chreode/.git\n' });
      expect(repoId(exec)).toBe('chreode');
    }
  );

  it('reads a local path of several parts the same way', () => {
    expect(repoId(fakeExec({ [ORIGIN]: '/srv/git/owner/name.git\n' }).exec)).toBe('owner/name');
  });

  it.each(['../../owner/name.git', './owner/name.git', '../owner/./name.git/'])(
    'passes over the dot segments of a relative path (%s)',
    (url) => {
      expect(repoId(fakeExec({ [ORIGIN]: `${url}\n` }).exec)).toBe('owner/name');
    }
  );

  it.each(['../name.git', '../../name.git', './name'])(
    'treats a relative path with one part (%s) as no origin, naming the directory',
    (url) => {
      const { exec } = fakeExec({ [ORIGIN]: `${url}\n`, [COMMON]: '/w/chreode/.git\n' });
      expect(repoId(exec)).toBe('chreode');
    }
  );

  it('when git fails altogether, names the current directory', () => {
    expect(repoId(fakeExec({}).exec)).toBe(basename(process.cwd()));
  });
});

describe('variantOf', () => {
  it('is empty for no arguments', () => {
    expect(variantOf([])).toBe('');
  });

  it('is the first 12 hex characters of the SHA-1 of the arguments joined by NUL', () => {
    expect(variantOf(['a'])).toBe('86f7e437faa5');
    expect(variantOf(['tsc', '-p', 'tsconfig.json'])).toBe('b7d5aecaa428');
  });

  it('changes with argument order', () => {
    expect(variantOf(['a', 'b'])).toBe('4a3dec2d1f82');
    expect(variantOf(['b', 'a'])).toBe('0668c5c2f163');
  });
});
