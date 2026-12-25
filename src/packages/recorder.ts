// Preloaded into every Node process a recorded step starts (`--import <this file>?root=…&out=…`
// in NODE_OPTIONS), and imported plainly by chreode for its helpers. Without `out` in its URL
// it installs nothing. It must import only `node:` modules and use erasable syntax, because
// Node loads the .ts itself when chreode runs from source. It must never break the step: every
// observation is best effort and swallows its own errors.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = '/node_modules/';

/** Why a Node version cannot be recorded, or null when it can. */
export function unrecordable(version: string): string | null {
  if (typeof nodeModule.registerHooks !== 'function') {
    return `Node ${version} has no module.registerHooks`;
  }
  // With any `load` hook registered, these two crash on programs such as npm
  // (ERR_INTERNAL_ASSERTION, "Unexpected module status 3"). 24.0.2 and 24.3.0 do not.
  if (version === 'v24.1.0' || version === 'v24.2.0') {
    return `Node ${version} can crash while it is recorded; use 24.3.0 or later`;
  }
  return null;
}

function posix(path: string): string {
  return sep === '\\' ? path.replaceAll('\\', '/') : path;
}

/** The lockfile key (`node_modules/a/node_modules/@b/c`) of the package holding `path`, or
 *  null when it is not in a package under `<root>/node_modules`. */
export function packageKey(root: string, path: string): string | null {
  const full = posix(isAbsolute(path) ? path : resolve(path));
  const prefix = posix(root);
  if (!full.startsWith(prefix + DIR)) return null;
  const start = full.lastIndexOf(DIR) + DIR.length;
  const [first, second] = full.slice(start).split('/');
  // Dot directories (.bin, .cache, .package-lock.json) are not packages.
  if (!first || first.startsWith('.')) return null;
  if (!first.startsWith('@')) return full.slice(prefix.length + 1, start) + first;
  return second ? `${full.slice(prefix.length + 1, start)}${first}/${second}` : null;
}

/** The words of a shell command that could name a program. Quotes and operators separate. */
export function commandWords(command: string): string[] {
  return command.split(/[\s;|&()<>"'`$={}]+/).filter((w) => w !== '');
}

/** Runtimes that read node_modules but never load this recorder. */
const OTHER_RUNTIMES = new Set(['bun', 'bunx', 'deno']);
const NODE_PROGRAMS = new Set(['node', 'nodejs', 'npm', 'npx']);

function programName(word: string): string {
  return basename(posix(word)).replace(/\.(exe|cmd)$/i, '');
}

/** The package a program word runs: a path into node_modules, or a name in its `.bin`. */
function programKey(root: string, word: string, cwd: string): string | null {
  const path = word.includes('/') ? resolve(cwd, word) : join(root, 'node_modules/.bin', word);
  if (!posix(path).startsWith(posix(root) + DIR)) return null;
  try {
    return packageKey(root, fs.realpathSync(path));
  } catch {
    return null;
  }
}

export interface Programs {
  /** Lockfile keys of packages whose programs are named. */
  keys: string[];
  /** Other runtimes named: what they read cannot be seen. */
  runtimes: string[];
}

/** What can be told from program names alone. This is how a compiled program is found when a
 *  shell starts it, since no recorder runs inside it. A word that only looks like a program
 *  adds a package the step does not use, which costs a run, never coverage. */
export function programsIn(
  root: string,
  words: readonly string[],
  cwd: string = process.cwd()
): Programs {
  const keys = new Set<string>();
  const runtimes = new Set<string>();
  for (const word of words) {
    const key = programKey(root, word, cwd);
    if (key !== null) keys.add(key);
    else if (OTHER_RUNTIMES.has(programName(word))) runtimes.add(programName(word));
  }
  return { keys: [...keys], runtimes: [...runtimes] };
}

type AnyFn = (this: unknown, ...args: unknown[]) => unknown;

/** Replace `owner[name]` with a version that calls `before` first and is otherwise the same,
 *  own properties (such as util.promisify's symbol) included. */
function observe(owner: object, name: string, before: (args: unknown[]) => void): void {
  const target = owner as Record<string, unknown>;
  const original = target[name];
  if (typeof original !== 'function') return;
  const call = original as AnyFn;
  const wrapped: AnyFn = function (...args) {
    try {
      before(args);
    } catch {
      // Never let recording change what the step does.
    }
    return call.apply(this, args);
  };
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
  target[name] = wrapped;
}

const READS = ['readFile', 'readFileSync', 'open', 'openSync', 'createReadStream'];
const COPIES = ['copyFile', 'copyFileSync'];

function install(self: string, root: string, out: string): void {
  const append = fs.appendFileSync;
  const seen = new Set<string>();
  const write = (kind: 'package' | 'gap', value: string): void => {
    const line = `${kind} ${value}`;
    if (seen.has(line)) return;
    seen.add(line);
    try {
      append(out, `${line}\n`);
    } catch {
      // The step outlived the recording.
    }
  };

  const file = (path: unknown): void => {
    const name =
      path instanceof URL ? fileURLToPath(path) : Buffer.isBuffer(path) ? path.toString() : path;
    if (typeof name !== 'string') return;
    const key = packageKey(root, name);
    if (key !== null) write('package', key);
  };

  const inRepo = (path: string): boolean => `${posix(path)}/`.startsWith(`${posix(root)}/`);

  /** A child is about to start: `words` are its program and, for a shell, its command's words;
   *  `args` are the arguments as given. */
  const child = (
    words: string[],
    args: readonly unknown[],
    { nodeOptions, cwd }: { nodeOptions: string | undefined; cwd: string }
  ): void => {
    const { keys, runtimes } = programsIn(root, words, cwd);
    for (const key of keys) write('package', key);
    // Started elsewhere (a test's scratch repo, say) and told of nothing here, a child resolves
    // packages from there, not from this repo.
    if (!inRepo(cwd) && ![...words, ...args].some((a) => String(a).includes(root))) return;
    for (const runtime of runtimes) write('gap', runtime);
    if (nodeOptions?.includes(self)) return;
    // A package's own helper script, given no arguments, was told of nothing in the repo
    // (vitest's watchdog is one): it counts as the package's program, like a compiled one.
    const script = args.length === 1 ? packageKey(root, String(args[0])) : null;
    if (script !== null) return write('package', script);
    const isNode = (w: string) => w === process.execPath || NODE_PROGRAMS.has(programName(w));
    if (keys.length > 0 || words.some(isNode)) {
      write('gap', `${programName(words[0] ?? '')} started without NODE_OPTIONS`);
    }
  };
  const isShell = (program: string) => /^(sh|bash|dash|zsh|ksh|cmd)$/.test(programName(program));
  const programWords = (program: string, args: readonly unknown[], shell = false): string[] =>
    shell || isShell(program)
      ? [program, ...args.flatMap((a) => commandWords(String(a)))]
      : [program];

  const reason = unrecordable(process.version);
  if (reason === null) {
    nodeModule.registerHooks({
      load(url, context, nextLoad) {
        try {
          if (url.startsWith('file:')) file(new URL(url));
        } catch {
          // Not a path this process can name.
        }
        return nextLoad(url, context);
      }
    });
  } else {
    write('gap', reason);
  }

  for (const name of READS) observe(fs, name, ([path]) => file(path));
  for (const name of COPIES) observe(fs, name, ([path]) => file(path));
  for (const name of ['readFile', 'open', 'copyFile']) {
    observe(fs.promises, name, ([path]) => file(path));
  }

  const directory = (cwd: unknown): string =>
    cwd instanceof URL
      ? fileURLToPath(cwd)
      : typeof cwd === 'string'
        ? resolve(cwd)
        : process.cwd();
  // Every asynchronous start (spawn, exec, execFile, fork) goes through this method.
  observe(childProcess.ChildProcess.prototype, 'spawn', ([options]) => {
    const o = options as { file: string; args?: string[]; envPairs?: string[]; cwd?: unknown };
    const pair = o.envPairs?.find((p) => p.startsWith('NODE_OPTIONS='));
    const args = (o.args ?? []).slice(1);
    child(programWords(o.file, args), args, {
      nodeOptions: pair?.slice('NODE_OPTIONS='.length),
      cwd: directory(o.cwd)
    });
  });
  const syncOptions = (args: unknown[]) => {
    const given = args.find((a) => typeof a === 'object' && a !== null && !Array.isArray(a)) as
      { env?: NodeJS.ProcessEnv; shell?: unknown; cwd?: unknown } | undefined;
    return {
      shell: Boolean(given?.shell),
      nodeOptions: (given?.env ?? process.env).NODE_OPTIONS,
      cwd: directory(given?.cwd)
    };
  };
  for (const name of ['spawnSync', 'execFileSync']) {
    observe(childProcess, name, (args) => {
      const options = syncOptions(args);
      const program = String(args[0]);
      const rest = Array.isArray(args[1]) ? (args[1] as unknown[]) : [];
      const words = options.shell ? commandWords(program) : [program];
      child([...words, ...programWords(program, rest, options.shell).slice(1)], rest, options);
    });
  }
  observe(childProcess, 'execSync', (args) => {
    child(['sh', ...commandWords(String(args[0]))], [], syncOptions(args));
  });

  nodeModule.syncBuiltinESMExports();
}

const params = new URL(import.meta.url).searchParams;
const root = params.get('root');
const out = params.get('out');
if (root !== null && out !== null) install(import.meta.url, root, out);
