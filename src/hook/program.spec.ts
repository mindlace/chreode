import { describe, expect, it } from 'vitest';
import {
  findProgram,
  MANAGER_COMMANDS,
  RUNNERS,
  SCRIPT_RUNNERS,
  WRAPPERS,
  type CommandWord
} from './program.js';

const w = (text: string): CommandWord[] =>
  text
    .split(' ')
    .filter((word) => word !== '')
    .map((word) => ({ raw: word, literal: word.startsWith('$') ? null : word }));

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
    ['bash -c $X', { kind: 'hidden' }],
    ['eval vitest', { kind: 'hidden' }],
    ['$CMD run', { kind: 'hidden' }],
    ['npx $TOOL', { kind: 'hidden' }],
    ['npm run $S', { kind: 'hidden' }],
    ['pnpm $S', { kind: 'hidden' }],
    ['timeout 60', { kind: 'none' }],
    ['npm run', { kind: 'none' }],
    ['', { kind: 'none' }]
  ])('findProgram(%j)', (input, expected) => {
    expect(findProgram(w(input))).toEqual(expected);
  });

  it('returns a -c script with spaces whole', () => {
    const words: CommandWord[] = [
      { raw: 'bash', literal: 'bash' },
      { raw: '-c', literal: '-c' },
      { raw: "'vitest run'", literal: 'vitest run' }
    ];
    expect(findProgram(words)).toEqual({ kind: 'shell', script: 'vitest run' });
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
      'caffeinate'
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
