import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildProgram,
  isInvokedDirectly,
  main,
  resolveSignoffOptions,
  type BurnInFlags,
  type FlakeReportFlags,
  type SignoffFlags,
  type TimingCheckFlags
} from './cli.js';
import type { RunContext } from './scheduler/contract/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'src/cli.ts');
const TSX = join(ROOT, 'node_modules/.bin/tsx');

type Actions = Parameters<typeof buildProgram>[0];

const ACTION_NAMES = [
  'signoff',
  'protect',
  'flakeReport',
  'burnIn',
  'timingCheck',
  'check',
  'run',
  'wait',
  'cancel',
  'jobs',
  'status',
  'schedulerReport',
  'schedulerReplay',
  'schedulerStop',
  'hook',
  'hookInstall',
  'wrapScripts',
  'install'
] as const;

function fakeActions(over: Partial<Actions> = {}): Actions {
  const base = Object.fromEntries(ACTION_NAMES.map((name) => [name, async () => 0]));
  return { ...(base as unknown as Actions), ...over };
}

/** Parses argv with every action recording its name and flags. */
async function parsed(argv: string[]): Promise<{ name: string; flags: Record<string, unknown> }[]> {
  const seen: { name: string; flags: Record<string, unknown> }[] = [];
  const recording = Object.fromEntries(
    ACTION_NAMES.map((name) => [
      name,
      async (flags: Record<string, unknown>) => {
        seen.push({ name, flags });
        return 0;
      }
    ])
  ) as unknown as Actions;
  const program = buildProgram(recording, () => {});
  const quiet = (c: Command): void => {
    c.exitOverride().configureOutput({ writeErr: () => {} });
    c.commands.forEach(quiet);
  };
  quiet(program);
  await program.parseAsync(argv, { from: 'user' });
  return seen;
}

const commandCalls = vi.hoisted(() => [] as { name: string; args: unknown[] }[]);
const recordAs = vi.hoisted(() => (name: string) => async (...args: unknown[]) => {
  commandCalls.push({ name, args });
  return 0;
});
vi.mock('./signoff/command.js', () => ({ signoffCommand: recordAs('signoff') }));
vi.mock('./check/index.js', () => ({ checkCommand: recordAs('check') }));
vi.mock('./run-command/index.js', () => ({ runCommand: recordAs('run') }));
vi.mock('./status/index.js', () => ({ statusCommand: recordAs('status') }));
// Tripwires: if the mocks above stop reaching `main`, fail rather than run a real signoff.
vi.mock('./signoff/run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./signoff/run.js')>()),
  runSignoff: () => {
    throw new Error('test reached real runSignoff');
  },
  runSignoffReport: () => {
    throw new Error('test reached real runSignoffReport');
  }
}));
vi.mock('./config/repo.js', () => ({
  repoConfigLoader: () => {
    throw new Error('test reached real repoConfigLoader');
  }
}));

function linkToCli(): string {
  const link = join(mkdtempSync(join(tmpdir(), 'chreode-bin-')), 'chreode.ts');
  symlinkSync(CLI, link);
  return link;
}

describe('resolveSignoffOptions', () => {
  it('defaults to an incremental, merging, pushing, policed run', () => {
    expect(resolveSignoffOptions({ merge: true, push: true }, {})).toEqual({
      full: false,
      dryRun: false,
      noMerge: false,
      noPush: false,
      allowStderr: false,
      base: null,
      skip: []
    });
  });

  it('honors CHREODE_* env set to exactly 1', () => {
    const env = {
      CHREODE_FULL: '1',
      CHREODE_NO_MERGE: '1',
      CHREODE_NO_PUSH: '1',
      CHREODE_ALLOW_STDERR: 'true'
    };
    expect(resolveSignoffOptions({ merge: true, push: true }, env)).toMatchObject({
      full: true,
      noMerge: true,
      noPush: true,
      allowStderr: false
    });
  });

  it('honors CHREODE_ALLOW_STDERR=1', () => {
    expect(resolveSignoffOptions({}, { CHREODE_ALLOW_STDERR: '1' }).allowStderr).toBe(true);
  });
});

describe('buildProgram', () => {
  it('parses repeatable --skip and the negated flags', async () => {
    let seen: SignoffFlags | null = null;
    const program = buildProgram(
      fakeActions({
        signoff: async (flags) => {
          seen = flags;
          return 0;
        }
      }),
      () => {}
    );
    program.exitOverride();
    await program.parseAsync(
      ['signoff', '--skip', 'lint', '--skip', 'test:e2e', '--no-merge', '--base', 'abc'],
      { from: 'user' }
    );
    expect(seen).toMatchObject({
      skip: ['lint', 'test:e2e'],
      merge: false,
      push: true,
      base: 'abc'
    });
  });

  function trapped(seen: {
    burnIn?: BurnInFlags;
    flakeReport?: FlakeReportFlags;
    timingCheck?: TimingCheckFlags;
  }) {
    const p = buildProgram(
      fakeActions({
        flakeReport: async (flags) => {
          seen.flakeReport = flags;
          return 0;
        },
        burnIn: async (flags) => {
          seen.burnIn = flags;
          return 0;
        },
        timingCheck: async (flags) => {
          seen.timingCheck = flags;
          return 0;
        }
      }),
      () => {}
    );
    // Subcommands copy settings at creation, so silence and trap each one directly.
    for (const c of [p, ...p.commands]) c.exitOverride().configureOutput({ writeErr: () => {} });
    return p;
  }

  it('parses burn-in --base/--head and flake-report --config', async () => {
    const seen: { burnIn?: BurnInFlags; flakeReport?: FlakeReportFlags } = {};
    await trapped(seen).parseAsync(['burn-in', '--base', 'b', '--head', 'h'], { from: 'user' });
    await trapped(seen).parseAsync(['flake-report', '--config', 'c.ts'], { from: 'user' });
    expect(seen.burnIn).toMatchObject({ base: 'b', head: 'h' });
    expect(seen.flakeReport).toMatchObject({ config: 'c.ts' });
  });

  it('parses timing-check --head and defaults it to HEAD', async () => {
    const seen: { timingCheck?: TimingCheckFlags } = {};
    await trapped(seen).parseAsync(['timing-check'], { from: 'user' });
    expect(seen.timingCheck).toEqual({ head: 'HEAD' });
    await trapped(seen).parseAsync(['timing-check', '--head', 'abc', '--config', 'c.ts'], {
      from: 'user'
    });
    expect(seen.timingCheck).toEqual({ head: 'abc', config: 'c.ts' });
  });

  it('timing-check rejects --base', async () => {
    await expect(
      trapped({}).parseAsync(['timing-check', '--base', 'b'], { from: 'user' })
    ).rejects.toThrow("unknown option '--base'");
  });

  it('burn-in requires --head', async () => {
    await expect(
      trapped({}).parseAsync(['burn-in', '--base', 'b'], { from: 'user' })
    ).rejects.toThrow("required option '--head <sha>' not specified");
  });
});

describe('invocation', () => {
  it('recognizes itself through a symlink, as npm installs bins', () => {
    const link = linkToCli();
    expect(isInvokedDirectly(pathToFileURL(CLI).href, link)).toBe(true);
    expect(isInvokedDirectly(pathToFileURL(CLI).href, join(ROOT, 'package.json'))).toBe(false);
    expect(isInvokedDirectly(pathToFileURL(CLI).href, undefined)).toBe(false);
  });

  it('prints the package version', () => {
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const r = spawnSync(TSX, [CLI, '--version'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(version);
  });

  it('runs identically when launched through a symlink', () => {
    const r = spawnSync(TSX, [linkToCli(), '--version'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).not.toBe('');
  });

  it('exits 1 on a config error, via the top-level catch', () => {
    const r = spawnSync(TSX, [CLI, 'signoff', '--config', '/nonexistent/chreode.config.ts'], {
      encoding: 'utf8',
      cwd: ROOT,
      env: { ...process.env, CHREODE_NO_SCHEDULER: '1' }
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[chreode]');
  });
});

describe('command table', () => {
  it.each<[string[], string, Record<string, unknown>]>([
    [['signoff'], 'signoff', { detach: true, merge: true, push: true }],
    [
      ['signoff', '--json', '--wait', '5m', '--no-detach', '--full'],
      'signoff',
      { json: true, wait: '5m', detach: false, full: true }
    ],
    [
      [
        'check',
        '--base',
        'abc',
        '--full',
        '--skip',
        'lint',
        '--skip',
        'test',
        '--allow-stderr',
        '--json',
        '--config',
        'c.ts',
        '--wait',
        '10m',
        '--no-detach'
      ],
      'check',
      {
        base: 'abc',
        full: true,
        skip: ['lint', 'test'],
        allowStderr: true,
        json: true,
        config: 'c.ts',
        wait: '10m',
        detach: false
      }
    ],
    [['check'], 'check', { skip: [], detach: true }],
    [
      ['run', '--label', 't', '--wait', '1h', '--', 'tsc', '-p', 'x'],
      'run',
      { label: 't', wait: '1h', detach: true, command: ['tsc', '-p', 'x'] }
    ],
    [
      ['run', '--json', '--no-detach', '--', 'true'],
      'run',
      { json: true, detach: false, command: ['true'] }
    ],
    [
      ['wait', 'ab12cd34', '--wait', '30s', '--json'],
      'wait',
      { job: 'ab12cd34', wait: '30s', json: true }
    ],
    [['cancel', 'ab12cd34'], 'cancel', { job: 'ab12cd34' }],
    [['jobs', '--all', '--json'], 'jobs', { all: true, json: true }],
    [['status', '--json'], 'status', { json: true }],
    [
      ['scheduler', 'report', '--since', '7d', '--json'],
      'schedulerReport',
      { since: '7d', json: true }
    ],
    [
      ['scheduler', 'replay', '--policy', 'fit-fifo', '--params', 'p.json', '--since', '1d'],
      'schedulerReplay',
      { policy: 'fit-fifo', params: 'p.json', since: '1d' }
    ],
    [['hook', 'install', '--dry-run'], 'hookInstall', { dryRun: true }],
    [
      ['wrap-scripts', '--dry-run', '--check', '--config', 'c.ts'],
      'wrapScripts',
      { dryRun: true, check: true, config: 'c.ts' }
    ],
    [
      ['install', '--dry-run', '--no-protect', '--repo', 'o/n', '--config', 'c.ts'],
      'install',
      { dryRun: true, protect: false, repo: 'o/n', config: 'c.ts' }
    ],
    [['install'], 'install', { protect: true }]
  ])('%j calls %s', async (argv, name, flags) => {
    const seen = await parsed(argv);
    expect(seen.map((s) => s.name)).toEqual([name]);
    expect(seen[0]!.flags).toMatchObject(flags);
  });

  it('hook and scheduler stop get an empty object', async () => {
    expect(await parsed(['hook'])).toEqual([{ name: 'hook', flags: {} }]);
    expect(await parsed(['scheduler', 'stop'])).toEqual([{ name: 'schedulerStop', flags: {} }]);
  });

  it('run keeps every word after -- for the command', async () => {
    const [call] = await parsed(['run', '--', 'vitest', '--json', '--wait', '5m', '--no-detach']);
    expect(call!.flags).toMatchObject({
      command: ['vitest', '--json', '--wait', '5m', '--no-detach'],
      detach: true
    });
    expect(call!.flags.json).toBeUndefined();
    expect(call!.flags.wait).toBeUndefined();
  });

  it('scheduler replay requires --policy', async () => {
    await expect(parsed(['scheduler', 'replay'])).rejects.toThrow(
      "required option '--policy <name>' not specified"
    );
  });

  it('wait and cancel without a job id, and run without a command, call no action', async () => {
    for (const argv of [['wait'], ['cancel'], ['run']]) {
      await expect(parsed(argv)).rejects.toThrow('missing required argument');
    }
  });
});

describe('main', () => {
  const ctx: RunContext = {
    signal: new AbortController().signal,
    onWait: () => {},
    onStep: () => {},
    cancel: () => {},
    testing: () => {}
  };
  const env = {
    CHREODE_FULL: '1',
    CHREODE_NO_MERGE: '1',
    CHREODE_NO_PUSH: '1',
    CHREODE_NO_SCHEDULER: '1'
  };
  const argv = (...words: string[]) => ['node', 'chreode', ...words];

  beforeEach(() => {
    commandCalls.length = 0;
  });

  it('hands its context to signoff, check and run', async () => {
    expect(await main(argv('signoff', '--no-detach'), env, ctx)).toBe(0);
    expect(await main(argv('check'), env, ctx)).toBe(0);
    expect(await main(argv('run', '--', 'true'), env, ctx)).toBe(0);
    expect(commandCalls.map((c) => [c.name, c.args[1]])).toEqual([
      ['signoff', ctx],
      ['check', ctx],
      ['run', ctx]
    ]);
    expect(commandCalls[2]!.args[0]).toMatchObject({ command: ['true'] });
  });

  it('hands its env, and nothing else, to those three as their dependencies', async () => {
    await main(argv('signoff'), env, ctx);
    await main(argv('check'), env);
    await main(argv('run', '--', 'true'), env);
    for (const call of commandCalls) {
      expect(call.args).toHaveLength(3);
      expect(call.args[2]).toEqual({ env });
      expect((call.args[2] as { env: unknown }).env).toBe(env);
    }
    expect(commandCalls.map((c) => c.name)).toEqual(['signoff', 'check', 'run']);
  });

  it('gives null without a context', async () => {
    await main(argv('check'), env);
    expect(commandCalls.map((c) => [c.name, c.args[1]])).toEqual([['check', null]]);
  });

  it('gives every other command null and no dependencies', async () => {
    await main(argv('status'), env, ctx);
    expect(commandCalls).toEqual([{ name: 'status', args: [{}, null] }]);
  });

  describe('run and its --', () => {
    const FORM = 'chreode run [options] -- <command...>';

    class Exited extends Error {}

    /**
     * Runs main, returning its code, every line it printed through console.error, what was
     * written to stdout, and each code the process was asked to exit with. An exit is trapped
     * (it throws, so the parse stops there) rather than ending the test process.
     */
    async function mainErr(
      ...words: string[]
    ): Promise<{ code: number; lines: string[]; out: string; exits: unknown[] }> {
      const lines: string[] = [];
      const exits: unknown[] = [];
      let out = '';
      const err = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
        lines.push(a.map(String).join(' '));
      });
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        out += String(chunk);
        return true;
      });
      const exit = vi.spyOn(process, 'exit').mockImplementation((c?: unknown) => {
        exits.push(c);
        throw new Exited(`exit ${String(c)}`);
      });
      try {
        return { code: await main(argv(...words), env), lines, out, exits };
      } finally {
        exit.mockRestore();
        write.mockRestore();
        err.mockRestore();
      }
    }

    it("leaves a command's own flags after -- untouched, even ones chreode also takes", async () => {
      const { code, lines } = await mainErr(
        'run',
        '--',
        'vitest',
        '--json',
        '--wait',
        '5m',
        '--label',
        'x',
        '--no-detach',
        '--',
        'y'
      );
      expect([code, lines]).toEqual([0, []]);
      expect(commandCalls).toHaveLength(1);
      const flags = commandCalls[0]!.args[0] as Record<string, unknown>;
      expect(flags.command).toEqual([
        'vitest',
        '--json',
        '--wait',
        '5m',
        '--label',
        'x',
        '--no-detach',
        '--',
        'y'
      ]);
      expect([flags.json, flags.wait, flags.label, flags.detach]).toEqual([
        undefined,
        undefined,
        undefined,
        true
      ]);
    });

    it('takes its own options before --', async () => {
      const { code, lines } = await mainErr(
        'run',
        '--label',
        't',
        '--json',
        '--wait=5m',
        '--no-detach',
        '--',
        'tsc',
        '--json'
      );
      expect([code, lines]).toEqual([0, []]);
      expect(commandCalls[0]!.args[0]).toEqual({
        label: 't',
        json: true,
        wait: '5m',
        detach: false,
        command: ['tsc', '--json']
      });
    });

    it.each<[string, string[]]>([
      ['no words at all', ['run']],
      ['a command and no --', ['run', 'vitest']],
      ['a command whose flags chreode would take', ['run', 'vitest', '--json']],
      ['options but no --', ['run', '--json', 'vitest']],
      ['a stray word before --', ['run', 'vitest', '--', '--json']],
      ['a stray word between options and --', ['run', '--label', 't', 'stray', '--', 'x']],
      ['an option that is not its own before --', ['run', '--bogus', '--', 'x']],
      ['a value given to a flag that takes none', ['run', '--json=1', '--', 'x']],
      ['nothing after --', ['run', '--']],
      ['the -- where the value of --label should be', ['run', '--label', '--', 'x']]
    ])('with %s, prints the form, returns 1 and calls no action', async (_case, words) => {
      const { code, lines, out, exits } = await mainErr(...words);
      expect(code).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^\[chreode\] /);
      expect(lines[0]).toContain(FORM);
      expect([out, exits]).toEqual(['', []]);
      expect(commandCalls).toEqual([]);
    });

    it.each([
      [['run', '--label', 'test:e2e', '--holds', 'port:4173', '--', 'playwright', 'test']],
      [['run', '--holds=port:4173', '--', 'playwright', 'test']]
    ])('%j says that --holds is gone, returns 1 and calls no action', async (words) => {
      const { code, lines } = await mainErr(...words);
      expect([code, lines]).toEqual([
        1,
        [
          '[chreode] run --holds: removed in 1.0. Let the command pick a free port; ' +
            'run commands that share files one after the other'
        ]
      ]);
      expect(commandCalls).toEqual([]);
    });

    it('after --, --holds is a word of the command', async () => {
      const { code, lines } = await mainErr('run', '--', 'x', '--holds', 'y');
      expect([code, lines]).toEqual([0, []]);
      expect(commandCalls[0]!.args[0]).toMatchObject({ command: ['x', '--holds', 'y'] });
    });

    it('gives run --label a -- x the label a and the command x', async () => {
      const { code, lines } = await mainErr('run', '--label', 'a', '--', 'x');
      expect([code, lines]).toEqual([0, []]);
      expect(commandCalls[0]!.args[0]).toMatchObject({ label: 'a', command: ['x'] });
    });

    it.each([
      [['run', '--help']],
      [['run', '-h']],
      [['run', '--help', '--', 'x']],
      [['run', '--label', '--help', '--', 'x']],
      [['run', '--label', '-h', '--', 'x']],
      [['run', '--wait', '--help', '--', 'x']],
      [['run', '--label', '--help']]
    ])('%j prints no form line and reaches the help of run', async (words) => {
      const { lines, out, exits } = await mainErr(...words);
      expect(lines.filter((l) => l.includes(FORM))).toEqual([]);
      expect(out).toMatch(/^Usage: chreode run /);
      expect(out).toContain('run a command through the scheduler');
      expect(exits).toEqual([0]);
      expect(commandCalls).toEqual([]);
    });

    it('after --, --help is a word of the command', async () => {
      const { code, lines, exits } = await mainErr('run', '--', 'x', '--help');
      expect([code, lines, exits]).toEqual([0, [], []]);
      expect(commandCalls[0]!.args[0]).toMatchObject({ command: ['x', '--help'] });
    });
  });
});
