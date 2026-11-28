import { describe, expect, it } from 'vitest';
import { decideCommand, inspect } from './decide.js';
import { decideCommand as exported } from './index.js';

const mediate = [
  { match: 'tsc', use: 'npm run typecheck' },
  { match: 'vitest', use: 'npm run test:unit -- <files>' },
  { match: 'npm run build', use: 'npx chreode run -- npm run build' },
  { match: 'npm run test', use: 'npx chreode check' }
];
const VITEST =
  '[chreode] `vitest` runs through the test queue here. Use: npm run test:unit -- <files>';
const TSC = '[chreode] `tsc` runs through the test queue here. Use: npm run typecheck';
const BUILD =
  '[chreode] `npm run build` runs through the test queue here. Use: npx chreode run -- npm run build';
const TEST = '[chreode] `npm run test` runs through the test queue here. Use: npx chreode check';
const UNANALYSED =
  '[chreode] this command could not be analysed, so it is refused. Run it in simpler pieces.';
const HIDDEN =
  '[chreode] this command hides what it runs, so it is refused. Name the program directly.';
const ALLOW = null;

describe('decideCommand', () => {
  it.each([
    // direct, path-qualified, wrapped, runner-prefixed
    ['vitest run src/a.spec.ts', VITEST],
    ['./node_modules/.bin/vitest', VITEST],
    ['timeout 60 tsc', TSC],
    ['FOO=1 env BAR=2 vitest', VITEST],
    ['npx vitest', VITEST],
    ['pnpm exec vitest', VITEST],
    ['time vitest', VITEST],
    // quoted and escaped program words
    ["'vitest' run", VITEST],
    ['"vitest"', VITEST],
    ['vi\\test', VITEST],
    // compound forms
    ['cd x; vitest', VITEST],
    ['cd x && vitest', VITEST],
    ['false || vitest', VITEST],
    ['vitest | tee out.txt', VITEST],
    ['(cd x; vitest)', VITEST],
    ['{ vitest; }', VITEST],
    ['if true; then vitest; fi', VITEST],
    ['if vitest; then echo ok; fi', VITEST],
    ['for f in a b; do vitest $f; done', VITEST],
    ['while true; do vitest; done', VITEST],
    ['case $x in a) vitest ;; esac', VITEST],
    ['echo $(vitest)', VITEST],
    ['echo `vitest`', VITEST],
    ['X=$(tsc) echo', TSC],
    ['echo a\nvitest', VITEST],
    ['vitest &', VITEST],
    ['! vitest', VITEST],
    ['f() { vitest; }', VITEST],
    // scripts
    ['npm run build', BUILD],
    ['npm run-script build', BUILD],
    ['pnpm run build', BUILD],
    ['yarn run build', BUILD],
    ['bun run build', BUILD],
    ['yarn build', BUILD],
    ['npm test', TEST],
    ['pnpm test', TEST],
    ['yarn test', TEST],
    ['pnpm vitest', VITEST],
    ['pnpm install', ALLOW],
    ['npm run lint', ALLOW],
    ['npm run vitest', ALLOW],
    // options around a package manager's command
    ['npm run -s build', BUILD],
    ['npm run --silent build', BUILD],
    ['npm --prefix web run build', BUILD],
    ['npm -w pkg test', TEST],
    ['pnpm -r build', BUILD],
    ['pnpm --filter x test', TEST],
    ['pnpm --filter=x test', TEST],
    ['pnpm -r exec vitest', VITEST],
    ['npx -p typescript tsc', TSC],
    ['npx --package typescript tsc', TSC],
    ['npm t', TEST],
    ['pnpm tst', TEST],
    ['yarn workspace foo vitest', VITEST],
    ['git diff --name-only | xargs vitest run', VITEST],
    ['xargs -n 1 vitest run', VITEST],
    ['npm --prefix web install', ALLOW],
    ['pnpm --filter x add y', ALLOW],
    ['yarn workspace foo add y', ALLOW],
    ['sudo vitest', ALLOW],
    // program words with an expansion
    ['$HOME/bin/tool arg', ALLOW],
    ['"$HOME/.cargo/bin/cargo" build', ALLOW],
    ['"${CLAUDE_PLUGIN_ROOT}/scripts/x.sh"', ALLOW],
    ['"$ROOT/node_modules/.bin/vitest"', VITEST],
    ['./bin/$TOOL', HIDDEN],
    ['${X}tool', HIDDEN],
    ['./scripts/*.sh', HIDDEN],
    ['vitest $FILES', VITEST],
    ['ls $DIR/*.ts', ALLOW],
    // -c arguments with an expansion
    ['bash -c "cd $DIR && ls"', ALLOW],
    ['bash -c "vitest $FILES"', VITEST],
    ['bash -c "$CMD run"', HIDDEN],
    [`bash -c "'"$X"'"`, ALLOW],
    ['bash -c "\\\\$X"', ALLOW],
    // command -v and -V
    ['command -v vitest', ALLOW],
    ['command -V tsc', ALLOW],
    ['command -pv tsc', ALLOW],
    ['command -v tsc >/dev/null 2>&1 && echo yes', ALLOW],
    ['if ! command -v tsc; then npm i; fi', ALLOW],
    ['command tsc', TSC],
    ['command -p tsc', TSC],
    ['command -v tsc && tsc', TSC],
    // chreode itself
    ['npx chreode run -- vitest', ALLOW],
    ['chreode check', ALLOW],
    ['npm run build && npx chreode run -- vitest', BUILD],
    // hidden
    ['eval "vitest"', HIDDEN],
    ['bash -c "$X"', HIDDEN],
    ['$CMD run', HIDDEN],
    ['"$CMD"', HIDDEN],
    ["bash -c 'vitest'", VITEST],
    ["sh -c 'cd x && vitest run'", VITEST],
    ["bash -c 'echo hi'", ALLOW],
    ["bash -c 'eval x'", HIDDEN],
    ["bash -c 'if true; then'", UNANALYSED],
    // order: the first finding decides
    ['tsc; eval x', TSC],
    ['eval x; tsc', HIDDEN],
    // not analysed
    ['if true; then', UNANALYSED],
    ['vitest; if true; then', UNANALYSED],
    // mediated words that are only arguments
    ['grep vitest package.json', ALLOW],
    ['echo tsc', ALLOW],
    ['cat <<EOF\nvitest\nEOF', ALLOW],
    ['git commit -m "run vitest"', ALLOW],
    ['ls', ALLOW],
    ['', ALLOW]
  ])('decideCommand(%j)', (command, reason) => {
    expect(decideCommand(command, mediate)).toEqual(
      reason === null ? { allow: true } : { allow: false, reason }
    );
  });

  const nest = (n: number): string => 'echo $('.repeat(n) + 'vitest' + ')'.repeat(n);

  it('reads nesting up to the limit and refuses past it', () => {
    expect(decideCommand(nest(5), mediate)).toEqual({ allow: false, reason: VITEST });
    expect(decideCommand(nest(60), mediate)).toEqual({ allow: false, reason: UNANALYSED });
  });

  it('pins the depth boundary for -c scripts', () => {
    const nestScript = (n: number, inner: string): string =>
      'echo $('.repeat(n) + inner + ')'.repeat(n);
    expect(decideCommand(nestScript(49, "bash -c 'ls'"), mediate)).toEqual({ allow: true });
    expect(decideCommand(nestScript(50, "bash -c 'ls'"), mediate)).toEqual({
      allow: false,
      reason: UNANALYSED
    });
  });

  it('allows everything for an empty list, without parsing', () => {
    expect(decideCommand('vitest', [])).toEqual({ allow: true });
    expect(decideCommand('eval x', [])).toEqual({ allow: true });
    expect(decideCommand('if true; then', [])).toEqual({ allow: true });
  });

  it('lets the first entry in list order win', () => {
    const decision = decideCommand('pnpm vitest', [
      { match: 'npm run vitest', use: 'A' },
      { match: 'vitest', use: 'B' }
    ]);
    expect(decision).toEqual({
      allow: false,
      reason: '[chreode] `npm run vitest` runs through the test queue here. Use: A'
    });
  });

  it('lets entries of another shape match nothing', () => {
    const odd = [
      { match: 'npx vitest', use: 'x' },
      { match: 'chreode', use: 'x' }
    ];
    expect(decideCommand('npx vitest', odd)).toEqual({ allow: true });
    expect(decideCommand('chreode check', odd)).toEqual({ allow: true });
  });

  it('is the function index.ts exports', () => {
    expect(exported).toBe(decideCommand);
  });
});

describe('inspect', () => {
  it('marks a sole plain command as simple', () => {
    const result = inspect('tsc', mediate);
    expect(result.analysed).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ kind: 'match', simple: true });
  });

  it('marks a match found inside a -c script as not simple', () => {
    const result = inspect("bash -c 'tsc'", mediate);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ kind: 'match', simple: false });
  });

  it('marks a match as not simple when it is not alone, redirected, assigned or wrapped', () => {
    for (const source of ['cd x; tsc', 'tsc > out', 'A=1 tsc', 'echo $(tsc)', 'command tsc']) {
      const result = inspect(source, mediate);
      expect(result.findings[0], source).toMatchObject({ kind: 'match', simple: false });
    }
  });

  it('is not analysed when a later part does not parse', () => {
    const result = inspect('tsc; if true; then', mediate);
    expect(result.analysed).toBe(false);
  });

  it('keeps the findings gathered before a -c script that is not analysed', () => {
    const result = inspect("tsc; bash -c 'if true; then'", mediate);
    expect(result.analysed).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ kind: 'match', entry: mediate[0] });
  });

  it('keeps matches that follow a -c script that is not analysed', () => {
    const result = inspect("bash -c 'if true; then'; tsc", mediate);
    expect(result.analysed).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ kind: 'match', entry: mediate[0] });
  });
});
