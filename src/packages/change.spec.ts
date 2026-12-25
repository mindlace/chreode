import { describe, expect, it } from 'vitest';
import { fakeExec, type Response } from '../../test/support/fake-exec.js';
import { dependencyChange } from './change.js';

const PKG = { name: 'w', version: '1.0.0', scripts: { test: 't' }, dependencies: { a: '^1' } };
const LOCK = {
  name: 'w',
  version: '1.0.0',
  lockfileVersion: 3,
  packages: {
    '': { name: 'w', version: '1.0.0', dependencies: { a: '^1' } },
    'node_modules/a': { version: '1.0.0', dependencies: { b: '1' } },
    'node_modules/b': { version: '1.0.0' }
  }
};
const FOUND = { version: 1, steps: { lint: ['a'] } };
const BUMPED = {
  ...LOCK,
  packages: { ...LOCK.packages, 'node_modules/b': { version: '1.0.1' } }
};

interface Side {
  pkg?: unknown;
  lock?: unknown;
  found?: unknown;
}
function change(before: Side, after: Side, paths = ['package.json', 'package-lock.json']) {
  const files = (rev: string, side: Side): Record<string, Response> => ({
    [`git show ${rev}:package.json`]: JSON.stringify(side.pkg ?? PKG),
    [`git show ${rev}:package-lock.json`]: JSON.stringify(side.lock ?? LOCK),
    [`git show ${rev}:chreode.deps.json`]:
      side.found === null ? new Error('no such path') : JSON.stringify(side.found ?? FOUND)
  });
  const { exec } = fakeExec({ ...files('b', before), ...files('h', after) });
  return dependencyChange('b', 'h', paths, exec, { unit: ['c'] });
}

describe('dependencyChange', () => {
  it('lists the lockfile entries that differ, and the findings of each side', () => {
    const found = { version: 1, steps: { lint: ['a', 'x'] } };
    expect(change({}, { lock: BUMPED, found }, ['src/x.ts', 'package-lock.json'])).toMatchObject({
      paths: ['package-lock.json'],
      changed: ['node_modules/b'],
      moved: [],
      recorded: { lint: ['a'] },
      extra: { lint: ['a', 'x'], unit: ['c'] }
    });
  });

  it('a new range for a dependency moves nothing; a new or moved dependency does', () => {
    const root = (deps: object) => ({
      ...LOCK,
      packages: { ...LOCK.packages, '': { name: 'w', version: '1.0.0', ...deps } }
    });
    const { dependencies: _, ...bare } = PKG;
    const to = (deps: object) => change({}, { pkg: { ...bare, ...deps }, lock: root(deps) })?.moved;
    expect(to({ dependencies: { a: '^2' } })).toEqual([]);
    expect(to({ dependencies: { a: '^1', b: '1' } })).toEqual(['b']);
    expect(to({ devDependencies: { a: '^1' } })).toEqual(['a']);
    expect(to({})).toEqual(['a']);
  });

  it('ignores the older copy of the packages that lockfileVersion 2 keeps', () => {
    const v2 = (lock: object, b: string) => ({ ...lock, dependencies: { b: { version: b } } });
    expect(change({ lock: v2(LOCK, '1.0.0') }, { lock: v2(BUMPED, '1.0.1') })?.changed).toEqual([
      'node_modules/b'
    ]);
  });

  it.each<[string, Side, Side]>([
    ['a script', {}, { pkg: { ...PKG, scripts: { test: 'u' } }, lock: BUMPED }],
    ['an override', {}, { pkg: { ...PKG, overrides: { b: '1' } }, lock: BUMPED }],
    ['the version', {}, { pkg: { ...PKG, version: '2.0.0' }, lock: BUMPED }],
    ['lockfileVersion', {}, { lock: { ...BUMPED, lockfileVersion: 4 } }],
    ['a dependency the lockfile lacks', {}, { pkg: { ...PKG, dependencies: { a: '^2' } } }],
    ['no findings at the base', { found: null }, { lock: BUMPED }],
    ['unreadable findings at HEAD', {}, { lock: BUMPED, found: { version: 2 } }],
    ['a workspace', {}, { lock: { ...LOCK, packages: { ...LOCK.packages, w: { link: true } } } }]
  ])('is null for %s', (_, before, after) => {
    expect(change(before, after)).toBeNull();
  });

  it('is null, without asking git, when neither package file changed', () => {
    const { exec, calls } = fakeExec({});
    expect(dependencyChange('b', 'h', ['src/x.ts', 'sub/package.json'], exec)).toBeNull();
    expect(calls).toEqual([]);
  });
});
