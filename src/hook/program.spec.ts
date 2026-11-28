import { describe, expect, it } from 'vitest';
import {
  findProgram,
  MANAGER_COMMANDS,
  MANAGER_VALUE_OPTIONS,
  RUNNER_VALUE_OPTIONS,
  RUNNERS,
  SCRIPT_RUNNERS,
  TEST_ALIASES,
  WRAPPERS,
  type CommandWord
} from './program.js';

/** An expansion or a glob, as a test word writes it. */
const OPAQUE = /[$*?]/;

/** Splits on spaces. A word is unquoted, so its text is the word itself. */
const w = (text: string): CommandWord[] =>
  text
    .split(' ')
    .filter((word) => word !== '')
    .map((word) => {
      const base = word.slice(word.lastIndexOf('/') + 1);
      return {
        raw: word,
        literal: OPAQUE.test(word) ? null : word,
        name: OPAQUE.test(base) ? null : base,
        text: word
      };
    });

const found = (program: string | null, script: string | null = null, shellWord = false) => ({
  kind: 'found',
  program,
  script,
  shellWord
});

describe('findProgram', () => {
  it.each([
    ['vitest run', found('vitest')],
    ['./node_modules/.bin/vitest', found('vitest')],
    ['/usr/bin/env vitest', found('vitest')],
    ['env FOO=1 BAR=2 vitest', found('vitest')],
    ['env -u X FOO=1 vitest', found('vitest')],
    ['timeout 60 tsc', found('tsc')],
    ['timeout -s KILL 60 vitest', found('vitest')],
    ['timeout --signal=KILL 60 vitest', found('vitest')],
    ['timeout --signal KILL 60 vitest', found('vitest')],
    ['timeout --kill-after 5 60 vitest', found('vitest')],
    ['env --unset X vitest', found('vitest')],
    ['env --chdir dir vitest', found('vitest')],
    ['env time -f %e tsc', found('tsc', null, true)],
    ['env -- vitest', found('vitest')],
    ['command -- vitest', found('vitest', null, true)],
    ['env -u A B=1 vitest', found('vitest')],
    ['bash -c', found('bash')],
    ['timeout $T vitest', found('vitest')],
    ['nice -n 5 vitest', found('vitest')],
    ['nohup vitest', found('vitest')],
    ['caffeinate -i -t 60 vitest', found('vitest')],
    ['command vitest', found('vitest', null, true)],
    ['exec tsc', found('tsc', null, true)],
    ['env time -p tsc', found('tsc', null, true)],
    ['npx vitest', found('vitest')],
    ['npx --no-install vitest run', found('vitest')],
    ['bunx vitest', found('vitest')],
    ['pnpx vitest', found('vitest')],
    ['npm exec -- vitest', found('vitest')],
    ['pnpm exec vitest', found('vitest')],
    ['pnpm dlx vitest', found('vitest')],
    ['yarn dlx vitest', found('vitest')],
    ['bun x vitest', found('vitest')],
    ['timeout 60 npx vitest', found('vitest')],
    ['env nice vitest', found('vitest')],
    ['npm run build', found(null, 'build')],
    ['npm run-script build', found(null, 'build')],
    ['pnpm run build', found(null, 'build')],
    ['yarn run build', found(null, 'build')],
    ['bun run build', found(null, 'build')],
    ['time npm run build', found(null, 'build', true)],
    ['npm test', found(null, 'test')],
    ['pnpm test', found(null, 'test')],
    ['yarn test', found(null, 'test')],
    ['pnpm vitest', found('vitest', 'vitest')],
    ['yarn build', found('build', 'build')],
    ['pnpm install', found('pnpm')],
    ['yarn add left-pad', found('yarn')],
    ['npm install', found('npm')],
    ['bun test', found('bun')],
    ['npx chreode run -- vitest', found('chreode')],
    ['chreode run -- eval x', found('chreode')],
    ['grep vitest package.json', found('grep')],
    ['bash build.sh', found('bash')],
    ['bash -c vitest', { kind: 'shell', script: 'vitest' }],
    ['sh -lc vitest', { kind: 'shell', script: 'vitest' }],
    ['/bin/zsh -c vitest', { kind: 'shell', script: 'vitest' }],
    ['bash -c $X', { kind: 'shell', script: '$X' }],
    ['eval vitest', { kind: 'hidden' }],
    ['$CMD run', { kind: 'hidden' }],
    ['npx $TOOL', { kind: 'hidden' }],
    ['npm run $S', { kind: 'hidden' }],
    ['pnpm $S', { kind: 'hidden' }],
    // xargs is a wrapper; sudo, watch and find -exec are not
    ['xargs vitest run', found('vitest')],
    ['xargs -n 1 vitest run', found('vitest')],
    ['xargs -0 -I {} vitest {}', found('vitest')],
    ['xargs -P 4 -L 1 -s 100 -E x -d , -a f -J % -R 1 -S 9 vitest', found('vitest')],
    ['xargs --max-args 1 --max-procs 2 --max-lines 3 vitest', found('vitest')],
    ['xargs --max-chars 9 --delimiter , --arg-file f vitest', found('vitest')],
    ['xargs --max-args=1 vitest', found('vitest')],
    ['xargs', { kind: 'none' }],
    ['sudo vitest', found('sudo')],
    ['watch vitest', found('watch')],
    ['find . -exec vitest ;', found('find')],
    // command -v and -V run nothing
    ['command -v vitest', { kind: 'none' }],
    ['command -V tsc', { kind: 'none' }],
    ['command -pv tsc', { kind: 'none' }],
    ['command -Vp tsc', { kind: 'none' }],
    ['command -p -v tsc', { kind: 'none' }],
    ['time command -v tsc', { kind: 'none' }],
    ['command -p tsc', found('tsc', null, true)],
    ['command -- -v', found('-v', null, true)],
    // a runner's value options
    ['npx -p typescript tsc', found('tsc')],
    ['npx --package typescript tsc', found('tsc')],
    ['npx --package=typescript tsc', found('tsc')],
    ['npx -y -p typescript tsc', found('tsc')],
    ['pnpm dlx -p typescript tsc', found('tsc')],
    // package-manager options before the command
    ['npm --prefix web run build', found(null, 'build')],
    ['npm -C web run build', found(null, 'build')],
    ['npm -w pkg test', found(null, 'test')],
    ['npm --workspace pkg test', found(null, 'test')],
    ['npm --workspace=pkg run build', found(null, 'build')],
    ['npm --prefix web install', found('npm')],
    ['npm --prefix web', found('npm')],
    ['npm --prefix', found('npm')],
    ['pnpm -r build', found('build', 'build')],
    ['pnpm --filter x test', found(null, 'test')],
    ['pnpm -F x test', found(null, 'test')],
    ['pnpm --dir x test', found(null, 'test')],
    ['pnpm -C x run build', found(null, 'build')],
    ['pnpm --filter=x test', found(null, 'test')],
    ['pnpm --filter x add y', found('pnpm')],
    ['yarn --cwd x build', found('build', 'build')],
    ['yarn --filter x', found('x', 'x')],
    ['bun --cwd x run build', found(null, 'build')],
    ['bun --filter x run build', found(null, 'build')],
    ['npm --filter x', found('npm')],
    // ... between the two words of a runner or a script runner, and before the script
    ['pnpm -r exec vitest', found('vitest')],
    ['npm -w pkg exec -- vitest', found('vitest')],
    ['bun --cwd x x vitest', found('vitest')],
    ['npm run -s build', found(null, 'build')],
    ['npm run --silent build', found(null, 'build')],
    ['npm run -w pkg build', found(null, 'build')],
    ['pnpm run --filter x build', found(null, 'build')],
    ['npm run -s', { kind: 'none' }],
    ['npm run -s $S', { kind: 'hidden' }],
    // test aliases
    ['npm t', found(null, 'test')],
    ['npm tst', found(null, 'test')],
    ['pnpm t', found(null, 'test')],
    ['pnpm tst', found(null, 'test')],
    ['yarn t', found('t', 't')],
    ['bun t', found('bun')],
    // yarn workspace
    ['yarn workspace foo vitest', found('vitest', 'vitest')],
    ['yarn workspace foo add y', found('yarn')],
    ['yarn workspace foo run build', found(null, 'build')],
    ['yarn workspace foo test', found(null, 'test')],
    ['yarn workspace foo --cwd x build', found('build', 'build')],
    ['yarn workspace foo', found('yarn')],
    ['yarn workspace', found('yarn')],
    // the program's word: only its written-out name counts
    ['$HOME/bin/tool arg', found('tool')],
    ['$HOME/.cargo/bin/cargo build', found('cargo')],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/x.sh', found('x.sh')],
    ['$ROOT/node_modules/.bin/vitest', found('vitest')],
    ['$D/npx vitest', found('vitest')],
    ['$D/pnpm vitest', found('vitest', 'vitest')],
    ['pnpm $D/vitest', found('vitest', null)],
    ['./bin/$TOOL', { kind: 'hidden' }],
    ['${X}tool', { kind: 'hidden' }],
    ['./scripts/*.sh', { kind: 'hidden' }],
    ['$DIR', { kind: 'hidden' }],
    ['vitest $FILES', found('vitest')],
    ['timeout 60', { kind: 'none' }],
    ['npm run', { kind: 'none' }],
    ['', { kind: 'none' }]
  ])('findProgram(%j)', (input, expected) => {
    expect(findProgram(w(input))).toEqual(expected);
  });

  const word = (raw: string, literal: string | null, name: string | null, text: string | null) => ({
    raw,
    literal,
    name,
    text
  });

  it('returns a -c script with spaces whole', () => {
    const words: CommandWord[] = [
      word('bash', 'bash', 'bash', 'bash'),
      word('-c', '-c', '-c', '-c'),
      word("'vitest run'", 'vitest run', 'vitest run', 'vitest run')
    ];
    expect(findProgram(words)).toEqual({ kind: 'shell', script: 'vitest run' });
  });

  it('returns the text of a -c argument with an expansion', () => {
    const words: CommandWord[] = [
      word('bash', 'bash', 'bash', 'bash'),
      word('-c', '-c', '-c', '-c'),
      word('"cd $DIR && ls"', null, null, 'cd $DIR && ls')
    ];
    expect(findProgram(words)).toEqual({ kind: 'shell', script: 'cd $DIR && ls' });
  });

  it('hides a -c argument whose text cannot be recovered', () => {
    const words: CommandWord[] = [
      word('bash', 'bash', 'bash', 'bash'),
      word('-c', '-c', '-c', '-c'),
      word('"$X"', null, null, null)
    ];
    expect(findProgram(words)).toEqual({ kind: 'hidden' });
  });

  it('reads a quoted program word by its name', () => {
    const words: CommandWord[] = [
      word('"$ROOT/bin/npx"', null, 'npx', '$ROOT/bin/npx'),
      word("'vitest'", 'vitest', 'vitest', 'vitest')
    ];
    expect(findProgram(words)).toEqual(found('vitest'));
  });
});

describe('constants', () => {
  it('equal the spec lists', () => {
    expect(WRAPPERS).toEqual([
      'env',
      'time',
      'nice',
      'nohup',
      'timeout',
      'command',
      'exec',
      'caffeinate',
      'xargs'
    ]);
    expect(RUNNERS).toEqual([
      'npx',
      'bunx',
      'pnpx',
      'npm exec',
      'pnpm exec',
      'pnpm dlx',
      'yarn dlx',
      'bun x'
    ]);
    expect(RUNNER_VALUE_OPTIONS).toEqual(['-p', '--package']);
    expect(TEST_ALIASES).toEqual(['test', 't', 'tst']);
    expect(MANAGER_VALUE_OPTIONS).toEqual({
      npm: ['--prefix', '-C', '-w', '--workspace'],
      pnpm: ['--filter', '-F', '-C', '--dir'],
      yarn: ['--cwd'],
      bun: ['--cwd', '--filter']
    });
    expect(SCRIPT_RUNNERS).toEqual([
      'npm run',
      'npm run-script',
      'pnpm run',
      'yarn run',
      'bun run'
    ]);
    expect(MANAGER_COMMANDS).toEqual([
      'add',
      'audit',
      'bin',
      'cache',
      'config',
      'create',
      'dlx',
      'exec',
      'global',
      'i',
      'import',
      'info',
      'init',
      'install',
      'link',
      'list',
      'ls',
      'node',
      'outdated',
      'pack',
      'patch',
      'prune',
      'publish',
      'rebuild',
      'remove',
      'root',
      'run',
      'set',
      'start',
      'store',
      'up',
      'update',
      'version',
      'why',
      'workspace',
      'workspaces'
    ]);
  });
});
