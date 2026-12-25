import { describe, expect, it } from 'vitest';
import { changedKeys, type DependencyChange } from './change.js';
import type { LockPackages } from './lockfile.js';
import { selectSteps } from './select.js';

// eslint -> glob; vitest -> vite -> esbuild; tsx -> esbuild
const LOCK: LockPackages = {
  '': { devDependencies: { eslint: '1', vitest: '1', tsx: '1', prettier: '1' } },
  'node_modules/eslint': { dependencies: { glob: '1' } },
  'node_modules/glob': {},
  'node_modules/vitest': { dependencies: { vite: '1' } },
  'node_modules/vite': { dependencies: { esbuild: '1' } },
  'node_modules/esbuild': {},
  'node_modules/tsx': { dependencies: { esbuild: '1' } },
  'node_modules/prettier': {}
};
const RECORDED = {
  lint: ['eslint', 'prettier'],
  test: ['tsx', 'vitest'],
  format: ['prettier'],
  workflows: []
};
const STEPS = ['format', 'lint', 'test', 'workflows'].map((label) => ({ label }));

const bump = (...names: string[]): LockPackages => ({
  ...LOCK,
  ...Object.fromEntries(
    names.map((n) => [`node_modules/${n}`, { ...LOCK[`node_modules/${n}`], version: '2' }])
  )
});

function select(
  after: LockPackages,
  over: Partial<DependencyChange> = {},
  steps: Parameters<typeof selectSteps>[1] = STEPS
) {
  return selectSteps(
    {
      paths: ['package-lock.json'],
      before: LOCK,
      after,
      changed: changedKeys(LOCK, after),
      moved: [],
      recorded: RECORDED,
      extra: {},
      ...over
    },
    steps
  );
}

describe('selectSteps', () => {
  it('runs the steps that use the changed package', () => {
    expect(select(bump('prettier'))).toEqual({
      changed: ['prettier'],
      steps: {
        format: { kind: 'uses', names: ['prettier'] },
        lint: { kind: 'uses', names: ['prettier'] }
      }
    });
  });

  it('a package deep in the tree runs the steps whose packages reach it, naming those', () => {
    expect(select(bump('esbuild'))).toEqual({
      changed: ['esbuild'],
      steps: { test: { kind: 'uses', names: ['tsx', 'vitest'] } }
    });
  });

  it('a package that starts depending on something new counts as changed', () => {
    const after = {
      ...LOCK,
      'node_modules/glob': { dependencies: { balanced: '1' } },
      'node_modules/balanced': {}
    };
    expect(Object.keys(select(after).steps)).toEqual(['lint']);
  });

  it('a removed package counts for the steps that reached it', () => {
    const { 'node_modules/glob': _, ...rest } = LOCK;
    expect(select({ ...rest, 'node_modules/eslint': {} })).toMatchObject({
      changed: ['eslint', 'glob'],
      steps: { lint: { kind: 'uses', names: ['eslint'] } }
    });
  });

  it('a package no step is known to use runs every step that uses packages', () => {
    const after = { ...LOCK, 'node_modules/stranger': {} };
    const by = { kind: 'unknown-change', why: 'no recorded step uses stranger' };
    expect(select(after).steps).toEqual({ format: by, lint: by, test: by });
  });

  it('so does a direct dependency added, removed or moved', () => {
    expect(select(bump('prettier'), { moved: ['prettier'] }).steps).toMatchObject({
      test: { kind: 'unknown-change', why: expect.stringContaining('(prettier)') }
    });
  });

  it('a step that is unrecorded, or marked *, always runs', () => {
    const { test: _, ...recorded } = RECORDED;
    expect(
      select(bump('eslint', 'glob'), { recorded: { ...recorded, format: ['*', 'prettier'] } }).steps
    ).toMatchObject({ format: { kind: 'unwatched' }, test: { kind: 'unrecorded' } });
  });

  it('names from elsewhere than the base can add a step but never excuse one', () => {
    const { test: _, ...recorded } = RECORDED;
    const extra = { format: ['eslint'], test: [], workflows: ['glob'] };
    // `other` keeps the packages of `test` known.
    const steps = [...STEPS, { label: 'other', packages: ['vitest', 'tsx'] }];
    expect(select(bump('glob'), { recorded, extra }, steps).steps).toEqual({
      format: { kind: 'uses', names: ['eslint'] },
      lint: { kind: 'uses', names: ['eslint'] },
      test: { kind: 'unrecorded' },
      workflows: { kind: 'uses', names: ['glob'] }
    });
  });

  it('declared packages replace recorded ones', () => {
    const steps = [{ label: 'lint', packages: ['vitest'] }, { label: 'test' }];
    expect(select(bump('eslint'), {}, steps).steps).toEqual({});
    expect(Object.keys(select(bump('vite'), {}, steps).steps)).toEqual(['lint', 'test']);
  });
});
