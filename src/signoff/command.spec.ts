import { describe, expect, it, vi } from 'vitest';
import {
  type JobsApi,
  type RunReport,
  type RunContext,
  type WatchIo
} from '../scheduler/contract/index.js';
import { memoryJobs } from '../scheduler/contract/fakes.js';
import { fakeExec } from '../../test/support/fake-exec.js';
import { repoConfigLoader } from '../config/repo.js';
import {
  commandDeps,
  jobArgv,
  runsInline,
  signoffCommand,
  submitAndWatch,
  type CommandDeps,
  type SignoffCommandDeps
} from './command.js';
import { resolveSignoffOptions } from './flags.js';

const ON = { CHREODE_SCHEDULER_DIR: '/tmp/s' }; // a scheduler that is enabled
const ctx: RunContext = {
  signal: new AbortController().signal,
  onWait: () => {},
  onStep: () => {},
  cancel: () => {},
  testing: () => {}
};

describe('runsInline', () => {
  it('is false with a scheduler, no context and no flag', () =>
    expect(runsInline({}, null, ON)).toBe(false));
  it('is true with a context', () => expect(runsInline({}, ctx, ON)).toBe(true));
  it('is true with --no-detach', () => expect(runsInline({ detach: false }, null, ON)).toBe(true));
  it('is true inside a grant', () =>
    expect(runsInline({}, null, { ...ON, CHREODE_GRANT: 'g1' })).toBe(true));
  it('ignores an empty CHREODE_GRANT', () =>
    expect(runsInline({}, null, { ...ON, CHREODE_GRANT: '' })).toBe(false));
  it('is true with CI=true and no scheduler directory', () =>
    expect(runsInline({}, null, { CI: 'true' })).toBe(true));
  it('is true with only CHREODE_LOCK_PATH', () =>
    expect(runsInline({}, null, { CHREODE_LOCK_PATH: '/tmp/l' })).toBe(true));
  it('is true with CHREODE_NO_SCHEDULER=1', () =>
    expect(runsInline({}, null, { ...ON, CHREODE_NO_SCHEDULER: '1' })).toBe(true));
});

describe('jobArgv', () => {
  it.each([
    [['--full', '--no-detach', '--json'], ['--full']],
    [['--wait', '5m', '--full'], ['--full']],
    [['--wait=5m', '--full'], ['--full']],
    [['--wait'], []],
    [
      ['--label', 'x', '--', 'npm', 'test', '--json', '--wait', '5m', '--no-detach'],
      ['--label', 'x', '--', 'npm', 'test', '--json', '--wait', '5m', '--no-detach']
    ]
  ])('%j becomes %j', (argv, want) => expect(jobArgv('run', argv, {}, '/repo/pkg')).toEqual(want));

  it.each([
    ['CHREODE_FULL', '--full'],
    ['CHREODE_NO_MERGE', '--no-merge'],
    ['CHREODE_NO_PUSH', '--no-push'],
    ['CHREODE_ALLOW_STDERR', '--allow-stderr']
  ])('signoff with %s=1 appends %s once', (key, flag) => {
    expect(jobArgv('signoff', [], { [key]: '1' }, '/repo/pkg')).toEqual([flag]);
    expect(jobArgv('signoff', [flag], { [key]: '1' }, '/repo/pkg')).toEqual([flag]);
    expect(jobArgv('signoff', [], { [key]: 'true' }, '/repo/pkg')).toEqual([]);
    expect(jobArgv('check', [], { [key]: '1' }, '/repo/pkg')).toEqual([]);
  });

  it('appends environment flags before any --', () =>
    expect(jobArgv('signoff', ['--x', '--', 'a'], { CHREODE_FULL: '1' }, '/repo/pkg')).toEqual([
      '--x',
      '--full',
      '--',
      'a'
    ]));

  describe('--config', () => {
    const cwd = '/repo/pkg';
    it.each(['signoff', 'check'] as const)('%s resolves a relative value against cwd', (kind) => {
      expect(jobArgv(kind, ['--config', '../alt.config.ts'], {}, cwd)).toEqual([
        '--config',
        '/repo/alt.config.ts'
      ]);
      expect(jobArgv(kind, ['--config=../alt.config.ts'], {}, cwd)).toEqual([
        '--config=/repo/alt.config.ts'
      ]);
    });
    it.each(['signoff', 'check'] as const)('%s keeps an absolute value', (kind) => {
      expect(jobArgv(kind, ['--config', '/abs/c.ts'], {}, cwd)).toEqual(['--config', '/abs/c.ts']);
      expect(jobArgv(kind, ['--config=/abs/c.ts'], {}, cwd)).toEqual(['--config=/abs/c.ts']);
    });
    it('leaves run untouched', () => {
      const argv = ['--label', 'x', '--', 'tool', '--config', 'rel.ts'];
      expect(jobArgv('run', argv, {}, cwd)).toEqual(argv);
    });
    it('leaves a --config after -- untouched', () => {
      const argv = ['--full', '--', '--config', 'rel.ts'];
      expect(jobArgv('signoff', argv, {}, cwd)).toEqual(argv);
    });
  });
});

type Watched = [
  string,
  { waitMs: number | null; json: 'record' | 'report' | null },
  WatchIo,
  JobsApi
];

function fakeDeps(over: Partial<CommandDeps> = {}) {
  const watched: Watched[] = [];
  const rec = { out: '', err: '', watched, calls: [] as string[] };
  const scripted = fakeExec({
    'git rev-parse --show-toplevel': '/repo\n',
    'git rev-parse HEAD': 'abc\n'
  });
  rec.calls = scripted.calls;
  const deps: CommandDeps = {
    jobs: memoryJobs(),
    watchToEnd: (id, opts, io, api) => {
      watched.push([id, opts, io, api as JobsApi]);
      return Promise.resolve(7);
    },
    io: {
      stdout: {
        write: (s: string) => {
          rec.out += s;
          return true;
        }
      } as NodeJS.WritableStream,
      stderr: {
        write: (s: string) => {
          rec.err += s;
          return true;
        }
      } as NodeJS.WritableStream,
      stdinIsTerminal: false,
      onSigint: () => () => {}
    },
    exec: scripted.exec,
    env: { CHREODE_SCHEDULER_DIR: '/tmp/s' },
    argv: [],
    cwd: () => '/repo/pkg',
    loadConfig: () => () => Promise.reject(new Error('unused')),
    ...over
  };
  return { deps, rec };
}

describe('submitAndWatch', () => {
  it('submits a new job and watches it', async () => {
    const { deps, rec } = fakeDeps({ argv: ['--full', '--json'] });
    expect(await submitAndWatch('signoff', { json: true }, deps)).toBe(7);
    const [job] = deps.jobs.listJobs();
    expect(job).toMatchObject({ kind: 'signoff', cwd: '/repo', head: 'abc', argv: ['--full'] });
    expect(rec.err).toBe(
      `[chreode] job ${job.id} submitted; its output is kept, and \`npx chreode wait ${job.id}\` prints it again\n`
    );
    expect(rec.watched[0]).toEqual([job.id, { waitMs: null, json: 'report' }, deps.io, deps.jobs]);
  });

  it('builds the check spec like signoff', async () => {
    const { deps } = fakeDeps();
    await submitAndWatch('check', {}, deps);
    expect(deps.jobs.listJobs()[0]).toMatchObject({ kind: 'check', cwd: '/repo', head: 'abc' });
  });

  it('builds the run spec from the typed directory', async () => {
    const { deps, rec } = fakeDeps({ argv: ['--', 'npm', 'test'] });
    await submitAndWatch('run', {}, deps);
    expect(deps.jobs.listJobs()[0]).toMatchObject({
      kind: 'run',
      cwd: '/repo/pkg',
      head: null,
      argv: ['--', 'npm', 'test']
    });
    expect(rec.calls).toEqual([]);
  });

  it('resolves --config against the typed directory', async () => {
    const { deps } = fakeDeps({ argv: ['--config', 'c.ts'] });
    await submitAndWatch('signoff', {}, deps);
    expect(deps.jobs.listJobs()[0].argv).toEqual(['--config', '/repo/pkg/c.ts']);
  });

  it('passes the environment to the job', async () => {
    const { deps } = fakeDeps();
    const submitJob = vi.spyOn(deps.jobs, 'submitJob');
    await submitAndWatch('signoff', {}, deps);
    expect(submitJob.mock.calls[0][0].env).toBe(deps.env);
  });

  it('says so when it joins', async () => {
    const { deps, rec } = fakeDeps();
    await submitAndWatch('signoff', {}, deps);
    rec.err = '';
    await submitAndWatch('signoff', {}, deps);
    const id = deps.jobs.listJobs()[0].id;
    expect(rec.err).toBe(`[chreode] joined job ${id}, already running\n`);
    expect(rec.watched.map((w) => w[0])).toEqual([id, id]);
  });

  it('returns 1 on a refusal', async () => {
    const { deps, rec } = fakeDeps();
    await submitAndWatch('signoff', {}, deps);
    const id = deps.jobs.listJobs()[0].id;
    expect(await submitAndWatch('check', {}, deps)).toBe(1);
    expect(rec.err.endsWith(`[chreode] job ${id} (signoff) is already active in /repo\n`)).toBe(
      true
    );
    expect(rec.watched).toHaveLength(1);
  });

  it('reads --wait', async () => {
    const { deps, rec } = fakeDeps();
    await submitAndWatch('signoff', { wait: '5m' }, deps);
    expect(rec.watched[0][1]).toEqual({ waitMs: 300000, json: null });
  });

  it('rejects a bad --wait before submitting', async () => {
    const { deps, rec } = fakeDeps();
    expect(await submitAndWatch('signoff', { wait: 'soon' }, deps)).toBe(1);
    expect(rec.err.startsWith('[chreode] ')).toBe(true);
    expect(rec.err).toContain('soon');
    expect(deps.jobs.listJobs()).toEqual([]);
  });

  it('gives inline when no job can be created', async () => {
    const { deps, rec } = fakeDeps({ jobs: memoryJobs({ failSubmit: new Error('disk full') }) });
    expect(await submitAndWatch('signoff', {}, deps)).toBe('inline');
    expect(rec.err).toBe(
      '[chreode] could not create a job (disk full); running in this process instead\n'
    );
    expect(rec.watched).toEqual([]);
  });

  it('gives inline when git cannot describe the checkout', async () => {
    const { exec } = fakeExec({
      'git rev-parse --show-toplevel': new Error('not a git repository')
    });
    const { deps, rec } = fakeDeps({ exec });
    expect(await submitAndWatch('signoff', {}, deps)).toBe('inline');
    expect(rec.err).toBe(
      '[chreode] could not create a job (not a git repository); running in this process instead\n'
    );
  });
});

describe('commandDeps', () => {
  it('spreads overrides over the defaults', () => {
    expect(commandDeps({ argv: ['x'] }).argv).toEqual(['x']);
    expect(commandDeps().loadConfig).toBe(repoConfigLoader);
  });
});

describe('signoffCommand', () => {
  const load = () => Promise.reject(new Error('unused'));
  function signoffDeps(over: Partial<SignoffCommandDeps> = {}) {
    const { deps, rec } = fakeDeps(over);
    const ran: unknown[][] = [];
    const seen: Array<string | undefined> = [];
    const full: SignoffCommandDeps = {
      ...deps,
      loadConfig: (flag) => {
        seen.push(flag);
        return load;
      },
      runSignoffReport: (...args) => {
        ran.push(args);
        const report: RunReport = { exitCode: 3, steps: [] };
        return Promise.resolve(report);
      },
      ...over
    };
    return { deps: full, rec, ran, seen };
  }

  it('runs inline with --no-detach', async () => {
    const { deps, rec, ran, seen } = signoffDeps();
    const flags = { detach: false, full: true, config: 'c.ts' };
    expect(await signoffCommand(flags, null, deps)).toBe(3);
    expect(ran[0]).toEqual([load, resolveSignoffOptions(flags, deps.env), {}, undefined]);
    expect(seen).toEqual(['c.ts']);
    expect(deps.jobs.listJobs()).toEqual([]);
    expect(rec.out).toBe('');
  });

  it('reports to its context', async () => {
    const { deps, ran } = signoffDeps();
    expect(await signoffCommand({}, ctx, deps)).toBe(3);
    expect(ran[0][3]).toBe(ctx);
    expect(deps.jobs.listJobs()).toEqual([]);
  });

  it('prints the report as the last stdout line with --json', async () => {
    const { deps, rec } = signoffDeps();
    await signoffCommand({ detach: false, json: true }, null, deps);
    expect(rec.out).toBe(JSON.stringify({ exitCode: 3, steps: [] }) + '\n');
  });

  it('prints no report to a context', async () => {
    const { deps, rec } = signoffDeps();
    await signoffCommand({ detach: false, json: true }, ctx, deps);
    expect(rec.out).toBe('');
  });

  it('submits and returns the watcher code', async () => {
    const { deps, ran } = signoffDeps();
    expect(await signoffCommand({}, null, deps)).toBe(7);
    expect(ran).toEqual([]);
  });

  it('runs inline when the submission fails', async () => {
    const { deps, rec, ran } = signoffDeps({
      jobs: memoryJobs({ failSubmit: new Error('disk full') })
    });
    expect(await signoffCommand({}, null, deps)).toBe(3);
    expect(ran).toHaveLength(1);
    expect(rec.err).toContain('could not create a job (disk full)');
  });

  it('does not run the work when the watcher fails', async () => {
    const { deps, ran } = signoffDeps({ watchToEnd: () => Promise.reject(new Error('lost')) });
    await expect(signoffCommand({}, null, deps)).rejects.toThrow('lost');
    expect(ran).toEqual([]);
  });

  it('returns 1 on a refusal without running', async () => {
    const { deps, ran } = signoffDeps();
    await deps.jobs.submitJob({ kind: 'check', cwd: '/repo', argv: [], head: 'abc', env: {} });
    expect(await signoffCommand({}, null, deps)).toBe(1);
    expect(ran).toEqual([]);
  });
});
