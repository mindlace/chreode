import { describe, expect, it } from 'vitest';
import { fakeExec } from '../../test/support/fake-exec.js';
import { resolveCheckBase, writeCheckNote } from './check-note.js';

const LIST = 'git rev-list --topo-order HEAD ^origin/main';

describe('resolveCheckBase', () => {
  it('returns the nearest commit with a check note', () => {
    const { exec, calls } = fakeExec({
      [LIST]: 'c3\nc2\nc1\n',
      'git notes --ref=chreode-check show c3': new Error('no note'),
      'git notes --ref=chreode show c3': new Error('no note'),
      'git notes --ref=chreode-check show c2': 'unit\n'
    });
    expect(resolveCheckBase('main', exec)).toEqual({ base: 'c2', source: 'check-note' });
    expect(calls.some((c) => c.includes('c1'))).toBe(false);
  });

  it('returns the nearest commit with a signoff note', () => {
    const { exec } = fakeExec({
      [LIST]: 'c3\nc2\nc1\n',
      'git notes --ref=chreode-check show c3': new Error('no note'),
      'git notes --ref=chreode show c3': new Error('no note'),
      'git notes --ref=chreode-check show c2': new Error('no note'),
      'git notes --ref=chreode show c2': 'unit\n'
    });
    expect(resolveCheckBase('main', exec)).toEqual({ base: 'c2', source: 'note' });
  });

  it('prefers the nearer commit whichever note it has', () => {
    const { exec } = fakeExec({
      [LIST]: 'c3\nc2\n',
      'git notes --ref=chreode-check show c3': new Error('no note'),
      'git notes --ref=chreode show c3': 'unit\n',
      'git notes --ref=chreode-check show c2': 'unit\n'
    });
    expect(resolveCheckBase('main', exec)).toEqual({ base: 'c3', source: 'note' });
  });

  it('calls a commit with both notes a check note', () => {
    const { exec } = fakeExec({
      [LIST]: 'c2\n',
      'git notes --ref=chreode-check show c2': 'unit\n',
      'git notes --ref=chreode show c2': 'unit\n'
    });
    expect(resolveCheckBase('main', exec)).toEqual({ base: 'c2', source: 'check-note' });
  });

  it('falls back to the merge base', () => {
    const { exec } = fakeExec({ [LIST]: '', 'git merge-base HEAD origin/main': 'b\n' });
    expect(resolveCheckBase('main', exec)).toEqual({ base: 'b', source: 'merge-base' });
  });

  it('throws when origin/main does not exist', () => {
    const { exec } = fakeExec({ [LIST]: new Error('unknown revision') });
    expect(() => resolveCheckBase('main', exec)).toThrow('unknown revision');
  });
});

describe('writeCheckNote', () => {
  it('writes the labels that ran', () => {
    const { exec, calls } = fakeExec({
      'git notes --ref=chreode-check add -f -m lint unit h': ''
    });
    writeCheckNote('h', ['lint', 'unit'], exec);
    expect(calls).toEqual(['git notes --ref=chreode-check add -f -m lint unit h']);
  });

  it('writes no-op for an empty run', () => {
    const { exec, calls } = fakeExec({ 'git notes --ref=chreode-check add -f -m no-op h': '' });
    writeCheckNote('h', [], exec);
    expect(calls).toEqual(['git notes --ref=chreode-check add -f -m no-op h']);
  });
});
