import { describe, expect, it } from 'vitest';
import type { RunContext } from '../scheduler/contract/index.js';
import { repoConfigLoader } from '../config/repo.js';
import { commandDeps, jobArgv, runsInline } from './command.js';

const ON = { CHREODE_SCHEDULER_DIR: '/tmp/s' }; // a scheduler that is enabled
const ctx: RunContext = {
  signal: new AbortController().signal,
  onWait: () => {},
  onStep: () => {}
};

describe('runsInline', () => {
  it('is false with a scheduler, no context and no flag', () =>
    expect(runsInline({}, null, ON)).toBe(false));
  it('is true with a context', () => expect(runsInline({}, ctx, ON)).toBe(true));
  it('is true with --no-detach', () => expect(runsInline({ detach: false }, null, ON)).toBe(true));
  it('is true inside a grant', () =>
    expect(runsInline({}, null, { ...ON, CHREODE_GRANT: 'g1' })).toBe(true));
  it('ignores an empty CHREODE_GRANT', () =>
    expect(runsInline({}, null, { ...ON, CHREODE_GRANT: '' })).toBe(false));
  it('is true with CI=true and no scheduler directory', () =>
    expect(runsInline({}, null, { CI: 'true' })).toBe(true));
  it('is true with only CHREODE_LOCK_PATH', () =>
    expect(runsInline({}, null, { CHREODE_LOCK_PATH: '/tmp/l' })).toBe(true));
  it('is true with CHREODE_NO_SCHEDULER=1', () =>
    expect(runsInline({}, null, { ...ON, CHREODE_NO_SCHEDULER: '1' })).toBe(true));
});

describe('jobArgv', () => {
  it.each([
    [['--full', '--no-detach', '--json'], ['--full']],
    [['--wait', '5m', '--full'], ['--full']],
    [['--wait=5m', '--full'], ['--full']],
    [['--wait'], []],
    [
      ['--label', 'x', '--', 'npm', 'test', '--json', '--wait', '5m', '--no-detach'],
      ['--label', 'x', '--', 'npm', 'test', '--json', '--wait', '5m', '--no-detach']
    ]
  ])('%j becomes %j', (argv, want) => expect(jobArgv('run', argv, {})).toEqual(want));

  it.each([
    ['CHREODE_FULL', '--full'],
    ['CHREODE_NO_MERGE', '--no-merge'],
    ['CHREODE_NO_PUSH', '--no-push'],
    ['CHREODE_ALLOW_STDERR', '--allow-stderr']
  ])('signoff with %s=1 appends %s once', (key, flag) => {
    expect(jobArgv('signoff', [], { [key]: '1' })).toEqual([flag]);
    expect(jobArgv('signoff', [flag], { [key]: '1' })).toEqual([flag]);
    expect(jobArgv('signoff', [], { [key]: 'true' })).toEqual([]);
    expect(jobArgv('check', [], { [key]: '1' })).toEqual([]);
  });

  it('appends environment flags before any --', () =>
    expect(jobArgv('signoff', ['--x', '--', 'a'], { CHREODE_FULL: '1' })).toEqual([
      '--x',
      '--full',
      '--',
      'a'
    ]));
});

describe('commandDeps', () => {
  it('spreads overrides over the defaults', () => {
    expect(commandDeps({ argv: ['x'] }).argv).toEqual(['x']);
    expect(commandDeps().loadConfig).toBe(repoConfigLoader);
  });
});
