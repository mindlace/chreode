import { describe, expect, it } from 'vitest';
import type { MediatedCommand } from '../config/types.js';
import { analyseScript } from './analyse.js';
import { decideCommand } from './decide.js';
import * as hook from './index.js';

const mediate: MediatedCommand[] = [
  { match: 'tsc', use: 'npm run typecheck' },
  { match: 'vitest', use: 'npm run test:unit' }
];

const CLEAR = { kind: 'clear' };
const UNANALYSABLE = { kind: 'unanalysable' };
const med = (match: string, simple: boolean) => ({ kind: 'mediated', match, simple });

const table: [string, unknown][] = [
  ['tsc -p tsconfig.json', med('tsc', true)],
  ['vitest run', med('vitest', true)],
  ['npx tsc', med('tsc', true)],
  ['timeout 60 tsc', med('tsc', true)],
  ['./node_modules/.bin/tsc', med('tsc', true)],
  ['chreode run -- tsc', CLEAR],
  ['npx chreode run -- vitest run', CLEAR],
  ['npm run build', CLEAR],
  ['prettier --check . && eslint .', CLEAR],
  ['tsc; vitest', med('tsc', false)],
  ['tsc && vitest run', med('tsc', false)],
  ['eslint . && vitest run', med('vitest', false)],
  ['false || tsc', med('tsc', false)],
  ['tsc | tee out.txt', med('tsc', false)],
  ['(tsc)', med('tsc', false)],
  ['{ tsc; }', med('tsc', false)],
  ['if true; then tsc; fi', med('tsc', false)],
  ['for f in a b; do tsc $f; done', med('tsc', false)],
  ['while true; do tsc; done', med('tsc', false)],
  ['case $x in a) tsc ;; esac', med('tsc', false)],
  ['tsc &', med('tsc', false)],
  ['! tsc', med('tsc', false)],
  ['NODE_ENV=test vitest run', med('vitest', false)],
  ['tsc > out.txt', med('tsc', false)],
  ['tsc 2>&1', med('tsc', false)],
  ['echo $(tsc)', med('tsc', false)],
  ["bash -c 'tsc'", med('tsc', false)],
  ['exec tsc', med('tsc', false)],
  ['time tsc', med('tsc', false)],
  ['command tsc', med('tsc', false)],
  ['tsc; eval x', med('tsc', false)],
  ['eval x; tsc', med('tsc', false)],
  ["bash -c 'if true; then'; tsc", med('tsc', false)],
  ["tsc; bash -c 'if true; then'", med('tsc', false)],
  ['echo $(( $(tsc) + 1 ))', med('tsc', false)],
  ['"$ROOT/node_modules/.bin/tsc" -p .', med('tsc', true)],
  ['bash -c "tsc $ARGS"', med('tsc', false)],
  ['command -v tsc', CLEAR],
  ['command -v tsc && tsc', med('tsc', false)],
  ['eval x', UNANALYSABLE],
  ['$CMD', UNANALYSABLE],
  ['bash -c "$X"', UNANALYSABLE],
  ['if true; then', UNANALYSABLE],
  ['', CLEAR]
];

describe('analyseScript', () => {
  it.each(table)('analyseScript(%j)', (body, expected) => {
    expect(analyseScript(body, mediate)).toEqual(expected);
  });

  it.each(['tsc', 'eval x', 'if true; then'])('returns clear for %j with an empty list', (body) => {
    expect(analyseScript(body, [])).toEqual(CLEAR);
  });

  it('matches a listed script', () => {
    expect(analyseScript('npm run build', [{ match: 'npm run build', use: 'x' }])).toEqual(
      med('npm run build', true)
    );
  });

  it.each(table)('is clear exactly when decideCommand allows: %j', (body) => {
    const clear = analyseScript(body, mediate).kind === 'clear';
    expect(clear).toBe(decideCommand(body, mediate).allow);
  });

  it('is the same function from the index', () => {
    expect(hook.analyseScript).toBe(analyseScript);
  });
});
