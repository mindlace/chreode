import { describe, expect, it, vi } from 'vitest';
import type { MediatedCommand } from '../config/types.js';
import type { analyseScript } from '../hook/index.js';
import type { ScriptSkip } from '../scheduler/contract/index.js';
import { planWrap } from './plan-wrap.js';

const mediate: MediatedCommand[] = [
  { match: 'tsc', use: 'npm run typecheck' },
  { match: 'npm run build', use: 'npx chreode run -- npm run build' }
];

// A stand-in for the hook's analyser: the hook unit is not needed here.
const analyse: typeof analyseScript = (body) => {
  if (body.startsWith('chreode ')) return { kind: 'clear' };
  if (body.includes('$(')) return { kind: 'unanalysable' };
  if (body.includes('tsc')) return { kind: 'mediated', match: 'tsc', simple: !body.includes('&&') };
  return { kind: 'clear' };
};

const left: [string, string, string, ScriptSkip | null][] = [
  ['a clear script', 'lint', 'eslint .', null],
  [
    'an unanalysable script',
    'gen',
    'echo $(tsc)',
    { name: 'gen', match: null, reason: 'unanalysable' }
  ],
  [
    'a lifecycle script',
    'prepare',
    'tsc -p .',
    { name: 'prepare', match: 'tsc', reason: 'lifecycle' }
  ],
  [
    'a lifecycle script that is also compound',
    'prepack',
    'tsc && cp a b',
    { name: 'prepack', match: 'tsc', reason: 'lifecycle' }
  ],
  [
    'a compound script',
    'build',
    'tsc && cp a b',
    { name: 'build', match: 'tsc', reason: 'compound' }
  ]
];

describe('planWrap', () => {
  it('returns the scripts unchanged, without analysing, when no match is one word', () => {
    const spy = vi.fn(analyse);
    const scripts = { typecheck: 'tsc' };
    expect(planWrap(scripts, [mediate[1]!], spy)).toEqual({ scripts, changes: [], skipped: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it('gives analyse only the one-word entries', () => {
    const spy = vi.fn(analyse);
    planWrap({ typecheck: 'tsc' }, mediate, spy);
    expect(spy).toHaveBeenCalledWith('tsc', [mediate[0]]);
  });

  it.each(left)('leaves %s alone', (_case, name, body, skip) => {
    expect(planWrap({ [name]: body }, mediate, analyse)).toEqual({
      scripts: { [name]: body },
      changes: [],
      skipped: skip ? [skip] : []
    });
  });

  it('wraps a simple mediated script, copying the body as it is', () => {
    const body = 'tsc  -p tsconfig.json ';
    const to = `chreode run --label typecheck -- ${body}`;
    expect(planWrap({ typecheck: body }, mediate, analyse)).toEqual({
      scripts: { typecheck: to },
      changes: [{ name: 'typecheck', from: body, to }],
      skipped: []
    });
  });

  it('copies a script that is not a string without analysing it', () => {
    const spy = vi.fn(analyse);
    expect(planWrap({ odd: 42, also: null }, mediate, spy).scripts).toEqual({
      odd: 42,
      also: null
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('keeps the keys in order and does not mutate the input', () => {
    const scripts = Object.freeze({ z: 'tsc', a: 'eslint .', m: 7, b: 'tsc && x' });
    const plan = planWrap(scripts, mediate, analyse);
    expect(Object.keys(plan.scripts)).toEqual(['z', 'a', 'm', 'b']);
    expect(scripts.z).toBe('tsc');
  });

  it('changes nothing on a second pass over its own output', () => {
    const first = planWrap({ typecheck: 'tsc', build: 'tsc && x' }, mediate, analyse);
    const second = planWrap(first.scripts, mediate, analyse);
    expect(second.scripts).toEqual(first.scripts);
    expect(second.changes).toEqual([]);
  });

  it.each(['test:unit', 'build.prod', 'a/b', '@x+y'])('keeps --label for the name %s', (name) => {
    const to = `chreode run --label ${name} -- tsc`;
    expect(planWrap({ [name]: 'tsc' }, mediate, analyse)).toEqual({
      scripts: { [name]: to },
      changes: [{ name, from: 'tsc', to }],
      skipped: []
    });
  });

  it.each(['my script', 'a&b', `it's`, '-x'])('wraps the name %j without --label', (name) => {
    const to = 'chreode run -- tsc';
    const first = planWrap({ [name]: 'tsc' }, mediate, analyse);
    expect(first).toEqual({
      scripts: { [name]: to },
      changes: [{ name, from: 'tsc', to }],
      skipped: []
    });
    const second = planWrap(first.scripts, mediate, analyse);
    expect(second.scripts).toEqual(first.scripts);
    expect(second.changes).toEqual([]);
  });
});
