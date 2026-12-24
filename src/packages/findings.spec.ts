import { describe, expect, it } from 'vitest';
import { fakeExec, type Response } from '../../test/support/fake-exec.js';
import {
  commitFindings,
  findingsOnlyPaths,
  FindingsError,
  formatFindings,
  onlyAdds,
  parseFindings,
  unionFindings
} from './findings.js';

const FILE = 'chreode.deps.json';

describe('the findings file', () => {
  it('is sorted, one name to a line, and reads back', () => {
    const text = formatFindings({ test: ['b', 'a', 'b'], lint: [] });
    expect(text).toBe(
      '{\n  "version": 1,\n  "steps": {\n    "lint": [],\n    "test": [\n      "a",\n      "b"\n    ]\n  }\n}\n'
    );
    expect(parseFindings(text)).toEqual({ lint: [], test: ['a', 'b'] });
  });

  it.each([
    ['broken JSON', '{', 'not valid JSON'],
    ['null', 'null', '"version": 1'],
    ['another version', '{"version":2,"steps":{}}', '"version": 1'],
    ['no steps', '{"version":1}', '"steps" object'],
    ['a step that is not a list', '{"version":1,"steps":{"x":"a"}}', 'step "x"']
  ])('refuses %s', (_name, text, why) => {
    expect(() => parseFindings(text)).toThrow(why);
  });

  it('unions steps and names', () => {
    expect(unionFindings({ a: ['x'], b: [] }, { a: ['w'], c: ['z'] })).toEqual({
      a: ['w', 'x'],
      b: [],
      c: ['z']
    });
  });

  it('onlyAdds: a lost name or a lost step is not an addition', () => {
    expect(onlyAdds({ a: ['x'] }, { a: ['w', 'x'], b: [] })).toBe(true);
    expect(onlyAdds({ a: ['x'] }, { a: [] })).toBe(false);
    expect(onlyAdds({ a: [] }, {})).toBe(false);
  });
});

describe('findingsOnlyPaths', () => {
  const at = (base: Response | null, head: Response) =>
    fakeExec({
      [`git show h:${FILE}`]: head,
      [`git ls-tree --name-only b -- ${FILE}`]: base === null ? '' : `${FILE}\n`,
      ...(base === null ? {} : { [`git show b:${FILE}`]: base })
    }).exec;
  const paths = ['src/x.ts', FILE];
  const one = formatFindings({ a: ['x'] });
  const two = formatFindings({ a: ['x', 'y'], b: [] });

  it('names the file when it only gained entries, or is new', () => {
    expect(findingsOnlyPaths('b', 'h', paths, at(one, two))).toEqual([FILE]);
    expect(findingsOnlyPaths('b', 'h', paths, at(null, one))).toEqual([FILE]);
  });

  it('does not when an entry was removed, the file was deleted, or either side is unreadable', () => {
    expect(findingsOnlyPaths('b', 'h', paths, at(two, one))).toEqual([]);
    expect(findingsOnlyPaths('b', 'h', paths, at(one, new Error('gone')))).toEqual([]);
    expect(findingsOnlyPaths('b', 'h', paths, at('{', two))).toEqual([]);
  });

  it('asks git nothing when the file did not change', () => {
    const { exec, calls } = fakeExec({});
    expect(findingsOnlyPaths('b', 'h', ['src/x.ts'], exec)).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('commitFindings', () => {
  const COMMIT = `git -c core.hooksPath=/dev/null commit --quiet -m chore: record the packages signoff steps use -- ${FILE}`;
  const good: Record<string, Response> = {
    [COMMIT]: '',
    'git rev-list --parents -n 1 HEAD': 'new old\n',
    'git diff --name-only --no-renames -z old..new': `${FILE}\0`,
    'git status --porcelain': ''
  };

  it('writes, commits, and returns the new commit', () => {
    const written: string[][] = [];
    const { exec } = fakeExec(good);
    expect(commitFindings('old', 'text', exec, (...a) => void written.push(a))).toBe('new');
    expect(written).toEqual([[FILE, 'text']]);
  });

  it.each<[string, Record<string, Response>]>([
    ['another file changed', { 'git diff --name-only --no-renames -z old..new': `${FILE}\0x\0` }],
    ['the parent is not the tested commit', { 'git rev-list --parents -n 1 HEAD': 'new other' }],
    ['the commit is a merge', { 'git rev-list --parents -n 1 HEAD': 'new old other' }],
    ['the tree is dirty', { 'git status --porcelain': ' M x\n' }]
  ])('refuses when %s', (_name, over) => {
    const { exec } = fakeExec({ ...good, ...over });
    expect(() => commitFindings('old', 'text', exec, () => {})).toThrow(FindingsError);
  });

  it('puts the file back when the commit fails', () => {
    const restore = `git checkout --quiet old -- ${FILE}`;
    const { exec, calls } = fakeExec({ [COMMIT]: new Error('no signing key'), [restore]: '' });
    expect(() => commitFindings('old', 'text', exec, () => {})).toThrow('no signing key');
    expect(calls.at(-1)).toBe(restore);
  });
});
