/** One word of a simple command, after its leading assignments. */
export interface CommandWord {
  /** The word as written in the source. */
  raw: string;
  /** Its text with quotes and escapes removed, or null when it is not a plain literal. */
  literal: string | null;
  /** The base name of the word (the part after its last written `/`) when that part is
   *  written out, or null when it holds an expansion, a command substitution or a glob. */
  name: string | null;
  /** The word with its quotes removed and each expansion left as it is written, or null
   *  when that text cannot be recovered from the parsed word. */
  text: string | null;
}

export type Program =
  | { kind: 'none' } // no program word: only assignments, or a wrapper with nothing after it
  | { kind: 'hidden' } // the command hides what it runs
  | { kind: 'shell'; script: string } // bash, sh or zsh with a -c argument, as its text
  | {
      kind: 'found';
      /** Base name of the program word, or null after a script runner. */
      program: string | null;
      /** The package script it runs, or null. */
      script: string | null;
      /** True when the program follows the wrapper `command`, `exec` or `time`. */
      shellWord: boolean;
    };

export const WRAPPERS: readonly string[] = [
  'env',
  'time',
  'nice',
  'nohup',
  'timeout',
  'command',
  'exec',
  'caffeinate',
  'xargs'
];
export const RUNNERS: readonly string[] = [
  'npx',
  'bunx',
  'pnpx',
  'npm exec',
  'pnpm exec',
  'pnpm dlx',
  'yarn dlx',
  'bun x'
];
export const RUNNER_VALUE_OPTIONS: readonly string[] = ['-p', '--package'];
export const SCRIPT_RUNNERS: readonly string[] = [
  'npm run',
  'npm run-script',
  'pnpm run',
  'yarn run',
  'bun run'
];
export const TEST_ALIASES: readonly string[] = ['test', 't', 'tst'];

type Manager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export const MANAGER_VALUE_OPTIONS: Readonly<Record<Manager, readonly string[]>> = {
  npm: ['--prefix', '-C', '-w', '--workspace'],
  pnpm: ['--filter', '-F', '-C', '--dir'],
  yarn: ['--cwd'],
  bun: ['--cwd', '--filter']
};
export const MANAGER_COMMANDS: readonly string[] = [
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
];

const SHELLS = ['bash', 'sh', 'zsh'];
const SHELL_WORD_WRAPPERS = ['command', 'exec', 'time'];
const OPTIONS_WITH_VALUE: Record<string, readonly string[]> = {
  env: ['-u', '-C', '-P', '-S', '--unset', '--chdir'],
  time: ['-o', '-f'],
  nice: ['-n'],
  exec: ['-a'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  caffeinate: ['-t', '-w'],
  xargs: [
    '-n',
    '-I',
    '-P',
    '-L',
    '-s',
    '-E',
    '-d',
    '-a',
    '-J',
    '-R',
    '-S',
    '--max-args',
    '--max-procs',
    '--max-lines',
    '--max-chars',
    '--delimiter',
    '--arg-file'
  ]
};
const MANAGERS: readonly string[] = Object.keys(MANAGER_VALUE_OPTIONS);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHORT_CLUSTER_WITH_C = /^-[A-Za-z]*c[A-Za-z]*$/;
/** `command -v`, `-V`, or a cluster holding either, such as `-pv`. */
const ASKS_WHETHER_IT_EXISTS = /^-[A-Za-z]*[vV][A-Za-z]*$/;

const NONE: Program = { kind: 'none' };
const HIDDEN: Program = { kind: 'hidden' };

const isOption = (word: CommandWord): boolean => word.raw.startsWith('-');
const isManager = (name: string): name is Manager => MANAGERS.includes(name);

const found = (program: string | null, script: string | null, shellWord: boolean): Program => ({
  kind: 'found',
  program,
  script,
  shellWord
});

/** Past a wrapper at `at` and its options, or null for `command -v` / `-V`, which runs nothing. */
function skipWrapper(words: readonly CommandWord[], at: number, wrapper: string): number | null {
  const withValue = OPTIONS_WITH_VALUE[wrapper] ?? [];
  let i = at + 1;
  while (i < words.length) {
    const option = words[i];
    if (option.raw === '--') {
      i++;
      break;
    }
    if (isOption(option)) {
      if (wrapper === 'command' && ASKS_WHETHER_IT_EXISTS.test(option.raw)) return null;
      i += withValue.includes(option.raw) ? 2 : 1;
    } else if (wrapper === 'env' && ASSIGNMENT.test(option.raw)) {
      i++;
    } else {
      break;
    }
  }
  return wrapper === 'timeout' ? i + 1 : i;
}

/** Past the options at `from`, where `withValue` lists those that take the next word. */
function skipOptions(words: readonly CommandWord[], from: number, withValue: readonly string[]) {
  let i = from;
  while (i < words.length && isOption(words[i])) i += withValue.includes(words[i].raw) ? 2 : 1;
  return i;
}

/** A shell at `at`: its -c argument's text, or the shell itself when it has none. */
function readShell(words: readonly CommandWord[], at: number, shellWord: boolean): Program {
  for (let i = at + 1; i < words.length; i++) {
    if (!SHORT_CLUSTER_WITH_C.test(words[i].raw)) continue;
    const script = words[i + 1];
    if (script === undefined) break;
    if (script.text === null) return HIDDEN;
    return { kind: 'shell', script: script.text };
  }
  return found(words[at].name, null, shellWord);
}

const isTestAlias = (manager: Manager, word: string): boolean =>
  manager === 'yarn' ? word === 'test' : manager !== 'bun' && TEST_ALIASES.includes(word);

/** What follows a package manager: the program found, or where a runner's program starts. */
type ManagerRead = { program: Program } | { next: number };

/** Reads the words from `from` that follow the package manager `manager`. */
function readManager(
  words: readonly CommandWord[],
  from: number,
  manager: Manager,
  shellWord: boolean
): ManagerRead {
  const valueOptions = MANAGER_VALUE_OPTIONS[manager];
  const at = skipOptions(words, from, valueOptions);
  const command = words[at];
  if (command === undefined) return { program: found(manager, null, shellWord) };
  const literal = command.literal;

  if (literal !== null && RUNNERS.includes(`${manager} ${literal}`)) {
    return { next: skipOptions(words, at + 1, RUNNER_VALUE_OPTIONS) };
  }
  if (literal !== null && SCRIPT_RUNNERS.includes(`${manager} ${literal}`)) {
    const script = words[skipOptions(words, at + 1, valueOptions)];
    if (script === undefined) return { program: NONE };
    if (script.literal === null) return { program: HIDDEN };
    return { program: found(null, script.literal, shellWord) };
  }
  if (literal !== null && isTestAlias(manager, literal)) {
    return { program: found(null, 'test', shellWord) };
  }
  if (manager === 'yarn' && literal === 'workspace') {
    return readManager(words, at + 2, manager, shellWord);
  }
  if ((manager === 'pnpm' || manager === 'yarn') && !MANAGER_COMMANDS.includes(literal ?? '')) {
    if (command.name === null) return { program: HIDDEN };
    return { program: found(command.name, literal, shellWord) };
  }
  return { program: found(manager, null, shellWord) };
}

/** Finds which program a simple command runs, from its words after any leading assignments. */
export function findProgram(words: readonly CommandWord[]): Program {
  let i = 0;
  let shellWord = false;

  while (i < words.length) {
    const name = words[i].name;
    if (name === null || name === 'eval') return HIDDEN;
    if (name === 'chreode') return found('chreode', null, shellWord);
    if (SHELLS.includes(name)) return readShell(words, i, shellWord);

    if (WRAPPERS.includes(name)) {
      if (SHELL_WORD_WRAPPERS.includes(name)) shellWord = true;
      const next = skipWrapper(words, i, name);
      if (next === null) return NONE;
      i = next;
      continue;
    }
    if (RUNNERS.includes(name)) {
      i = skipOptions(words, i + 1, RUNNER_VALUE_OPTIONS);
      continue;
    }
    if (isManager(name)) {
      const read = readManager(words, i + 1, name, shellWord);
      if ('program' in read) return read.program;
      i = read.next;
      continue;
    }
    return found(name, null, shellWord);
  }

  return NONE;
}
