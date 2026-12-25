import { describe, expect, it } from 'vitest';
import { closure, parseLockfile, resolvePackage, rootsOf, type LockPackages } from './lockfile.js';

const LOCK: LockPackages = {
  '': { dependencies: { a: '1' }, devDependencies: { tool: '1', '@s/p': '1' } },
  'node_modules/a': { dependencies: { shared: '1' } },
  'node_modules/shared': { dependencies: { a: '1' } },
  'node_modules/tool': {
    dependencies: { shared: '2' },
    peerDependencies: { '@s/p': '*', absent: '*' },
    optionalDependencies: { native: '1' }
  },
  'node_modules/tool/node_modules/shared': { dependencies: { deep: '1' } },
  'node_modules/deep': {},
  'node_modules/native': {},
  'node_modules/@s/p': {},
  'node_modules/stray': {}
};

describe('parseLockfile', () => {
  it('reads packages', () => {
    expect(parseLockfile(JSON.stringify({ packages: LOCK }))).toEqual(LOCK);
  });

  it.each([
    ['not JSON', '{', 'not valid JSON'],
    ['lockfileVersion 1', '{"dependencies":{}}', 'lockfileVersion 2'],
    ['null', 'null', 'lockfileVersion 2'],
    ['a workspace', '{"packages":{"":{},"node_modules/w":{"link":true}}}', 'workspaces']
  ])('refuses %s', (_name, text, why) => {
    expect(() => parseLockfile(text)).toThrow(why);
  });
});

describe('resolvePackage', () => {
  it('takes the nearest copy, walking up', () => {
    expect(resolvePackage(LOCK, 'node_modules/tool', 'shared')).toBe(
      'node_modules/tool/node_modules/shared'
    );
    expect(resolvePackage(LOCK, 'node_modules/tool/node_modules/shared', 'deep')).toBe(
      'node_modules/deep'
    );
    expect(resolvePackage(LOCK, 'node_modules/a', 'shared')).toBe('node_modules/shared');
    expect(resolvePackage(LOCK, '', 'absent')).toBeNull();
  });
});

describe('closure', () => {
  it('follows peers and optional packages, and survives a cycle', () => {
    expect([...closure(LOCK, 'node_modules/tool')].sort()).toEqual([
      'node_modules/@s/p',
      'node_modules/deep',
      'node_modules/native',
      'node_modules/tool',
      'node_modules/tool/node_modules/shared'
    ]);
    expect([...closure(LOCK, 'node_modules/a')].sort()).toEqual([
      'node_modules/a',
      'node_modules/shared'
    ]);
  });
});

describe('rootsOf', () => {
  it('names direct dependencies, and nothing they already reach', () => {
    expect(rootsOf(LOCK, ['node_modules/tool', 'node_modules/deep', 'node_modules/@s/p'])).toEqual([
      '@s/p',
      'tool'
    ]);
  });

  it('keeps a package no opened direct dependency reaches, by its install path', () => {
    expect(
      rootsOf(LOCK, [
        'node_modules/a',
        'node_modules/stray',
        'node_modules/tool/node_modules/shared'
      ])
    ).toEqual(['a', 'stray', 'tool/node_modules/shared']);
  });

  it('drops what the lockfile does not hold', () => {
    expect(rootsOf(LOCK, ['node_modules/unknown'])).toEqual([]);
  });
});
