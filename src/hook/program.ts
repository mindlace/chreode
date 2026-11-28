/** One word of a simple command, after its leading assignments. */
export interface CommandWord {
  /** The word as written in the source. */
  raw: string;
  /** Its text with quotes and escapes removed, or null when it is not a plain literal. */
  literal: string | null;
}

export type Program =
  | { kind: 'none' } // no program word: only assignments, or a wrapper with nothing after it
  | { kind: 'hidden' } // the command hides what it runs
  | { kind: 'shell'; script: string } // bash, sh or zsh with a literal -c argument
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
  'caffeinate'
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
export const SCRIPT_RUNNERS: readonly string[] = [
  'npm run',
  'npm run-script',
  'pnpm run',
  'yarn run',
  'bun run'
];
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
  caffeinate: ['-t', '-w']
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHORT_CLUSTER_WITH_C = /^-[A-Za-z]*c[A-Za-z]*$/;

const baseName = (literal: string): string => literal.slice(literal.lastIndexOf('/') + 1);
const isOption = (word: CommandWord): boolean => word.raw.startsWith('-');

/** Finds which program a simple command runs, from its words after any leading assignments. */
export function findProgram(words: readonly CommandWord[]): Program {
  let i = 0;
  let shellWord = false;

  while (i < words.length) {
    const word = words[i];
    if (word.literal === null) return { kind: 'hidden' };
    const candidate = baseName(word.literal);
    const next = words[i + 1];
    const nextLiteral = next?.literal ?? null;

    if (candidate === 'chreode') {
      return { kind: 'found', program: 'chreode', script: null, shellWord };
    }
    if (candidate === 'eval') return { kind: 'hidden' };

    if (SHELLS.includes(candidate)) {
      for (let j = i + 1; j < words.length; j++) {
        if (!SHORT_CLUSTER_WITH_C.test(words[j].raw)) continue;
        const script = words[j + 1];
        if (script === undefined) break;
        if (script.literal === null) return { kind: 'hidden' };
        return { kind: 'shell', script: script.literal };
      }
      return { kind: 'found', program: candidate, script: null, shellWord };
    }

    if (WRAPPERS.includes(candidate)) {
      if (SHELL_WORD_WRAPPERS.includes(candidate)) shellWord = true;
      const withValue = OPTIONS_WITH_VALUE[candidate] ?? [];
      i++;
      while (i < words.length) {
        const option = words[i];
        if (option.raw === '--') {
          i++;
          break;
        }
        if (isOption(option)) {
          i += withValue.includes(option.raw) ? 2 : 1;
        } else if (candidate === 'env' && ASSIGNMENT.test(option.raw)) {
          i++;
        } else {
          break;
        }
      }
      if (candidate === 'timeout') i++;
      continue;
    }

    if (
      RUNNERS.includes(candidate) ||
      (nextLiteral !== null && RUNNERS.includes(`${candidate} ${nextLiteral}`))
    ) {
      i += RUNNERS.includes(candidate) ? 1 : 2;
      while (i < words.length && isOption(words[i])) i++;
      continue;
    }

    if (nextLiteral !== null && SCRIPT_RUNNERS.includes(`${candidate} ${nextLiteral}`)) {
      const script = words[i + 2];
      if (script === undefined) return { kind: 'none' };
      if (script.literal === null) return { kind: 'hidden' };
      return { kind: 'found', program: null, script: script.literal, shellWord };
    }

    const isManager = candidate === 'npm' || candidate === 'pnpm' || candidate === 'yarn';
    if (isManager && nextLiteral === 'test') {
      return { kind: 'found', program: null, script: 'test', shellWord };
    }
    if ((candidate === 'pnpm' || candidate === 'yarn') && next !== undefined) {
      if (next.literal === null) return { kind: 'hidden' };
      if (!MANAGER_COMMANDS.includes(next.literal)) {
        return { kind: 'found', program: baseName(next.literal), script: next.literal, shellWord };
      }
    }

    return { kind: 'found', program: candidate, script: null, shellWord };
  }

  return { kind: 'none' };
}
