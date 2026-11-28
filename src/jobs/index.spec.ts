import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as mod from './index.js';
import { createJobs, defaultJobsDeps, makeStartOf, type JobsDeps } from './index.js';
import { harness, sink } from './testing.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('createJobs', () => {
  it('binds all six functions to the injected dependencies', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    const api = createJobs(h.deps);
    const { job } = await api.submitJob({
      kind: 'run',
      cwd: '/w',
      argv: ['--', 'true'],
      head: null,
      env: {}
    });
    expect(api.readJob(job.id)?.runnerPid).toBe(4001);
    expect(api.listJobs({ active: true }).map((j) => j.id)).toEqual(['aaaaaaaa']);
    expect(await api.runJob('aaaaaaaa', async () => 0)).toBe(0);
    expect((await api.watchJob('aaaaaaaa', { waitMs: null, out: sink() })).state).toBe('passed');
    expect((await api.cancelJob('aaaaaaaa')).state).toBe('passed');
  });

  it('reads CHREODE_SCHEDULER_DIR at each call by default', () => {
    vi.stubEnv('CHREODE_SCHEDULER_DIR', '/nowhere/a');
    const seen: string[] = [];
    const fs = {
      readdirSync: (p: string) => {
        seen.push(p);
        return [];
      }
    } as unknown as JobsDeps['fs'];
    const api = createJobs({ fs });
    api.listJobs();
    vi.stubEnv('CHREODE_SCHEDULER_DIR', '/nowhere/b');
    api.listJobs();
    expect(seen).toEqual(['/nowhere/a/jobs', '/nowhere/b/jobs']);
  });

  it('exports QUEUED_LIMIT_MS and START_SLACK_MS', () => {
    expect(mod.QUEUED_LIMIT_MS).toBe(5 * 60_000);
    expect(mod.START_SLACK_MS).toBe(5_000);
  });

  it('exports jobs with the five API functions, and the same functions at module level', () => {
    expect(Object.keys(mod.jobs).sort()).toEqual(
      ['cancelJob', 'listJobs', 'readJob', 'submitJob', 'watchJob'].sort()
    );
    for (const name of ['submitJob', 'watchJob', 'cancelJob', 'readJob', 'listJobs'] as const) {
      expect(mod[name]).toBe(mod.jobs[name]);
    }
    expect(typeof mod.runJob).toBe('function');
  });
});

describe('defaultJobsDeps', () => {
  it('pidAlive is true for this process and false for a pid that does not exist', () => {
    const { pidAlive } = defaultJobsDeps();
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2 ** 30)).toBe(false);
  });

  it('startOf reads this process start as UTC, and gives null for no process', () => {
    const { startOf } = defaultJobsDeps();
    const expected = Date.now() - process.uptime() * 1000;
    const mine = startOf(process.pid);
    expect(typeof mine).toBe('number');
    expect(Math.abs(mine! - expected)).toBeLessThanOrEqual(mod.START_SLACK_MS);
    expect(startOf(2 ** 30)).toBeNull();
  });

  it('startOf gives null on win32 without running anything', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      expect(defaultJobsDeps().startOf(process.pid)).toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('exports START_OF_LIMIT_MS as 2000', () => {
    expect(mod.START_OF_LIMIT_MS).toBe(2_000);
  });

  it('newId gives eight hex characters', () => {
    expect(defaultJobsDeps().newId()).toMatch(/^[0-9a-f]{8}$/);
  });

  it('onSigterm adds one SIGTERM listener and its return value removes it', () => {
    const before = process.listenerCount('SIGTERM');
    const off = defaultJobsDeps().onSigterm(() => {});
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    off();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('exports the submit lock polling constants', () => {
    expect(mod.SUBMIT_LOCK_POLL_MS).toBe(50);
    expect(mod.SUBMIT_LOCK_MAX_WAIT_MS).toBe(60_000);
  });

  it('lock waits without writing a line, and resolves once the holder releases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chreode-jobs-'));
    tempDirs.push(dir);
    const path = join(dir, 'submit');
    const lock = defaultJobsDeps().lock;
    const releaseFirst = await lock(path).acquire();
    const realSetTimeout = globalThis.setTimeout;
    let sawWait!: () => void;
    const waiting = new Promise<void>((resolve) => {
      sawWait = resolve;
    });
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) => {
      if (ms === mod.SUBMIT_LOCK_POLL_MS) sawWait();
      return realSetTimeout(handler, ms);
    }) as unknown as typeof setTimeout);
    const spies = [
      vi.spyOn(process.stdout, 'write'),
      vi.spyOn(process.stderr, 'write'),
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'error')
    ];
    const second = lock(path).acquire();
    await waiting;
    await releaseFirst();
    const releaseSecond = await second;
    await releaseSecond();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('makeStartOf with its command replaced', () => {
  type Run = NonNullable<Parameters<typeof makeStartOf>[0]>;
  const fail = (props: Record<string, unknown>) => () => {
    throw Object.assign(new Error('failed'), props);
  };
  const stub = (impl: (...a: unknown[]) => unknown) => {
    const run = vi.fn(impl);
    return { run, startOf: makeStartOf(run as unknown as Run) };
  };

  it.each([
    ['cannot be started', { code: 'ENOENT', errno: -2 }],
    ['runs out its limit', { code: 'ETIMEDOUT', signal: 'SIGKILL', status: null }]
  ])('gives null for a command that %s, and runs nothing afterwards', (_name, props) => {
    const { run, startOf } = stub(fail(props));
    expect(startOf(123)).toBeNull();
    expect(startOf(456)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('gives null for a command that ends with a failure, and runs it again', () => {
    const { run, startOf } = stub(fail({ status: 1 }));
    expect(startOf(123)).toBeNull();
    expect(startOf(123)).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('remembers per instance, not across instances', () => {
    const a = stub(fail({ code: 'ENOENT' }));
    const b = stub(() => 'Sat Nov 28 10:40:00 2026\n');
    expect(a.startOf(1)).toBeNull();
    expect(b.startOf(1)).toBe(Date.UTC(2026, 10, 28, 10, 40, 0));
    expect(b.run).toHaveBeenCalledTimes(1);
  });

  it('gives the command START_OF_LIMIT_MS as its time limit', () => {
    const { run, startOf } = stub(() => '');
    startOf(123);
    const [file, args, options] = run.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(file).toBe('ps');
    expect(args).toEqual(['-o', 'lstart=', '-p', '123']);
    expect(options.timeout).toBe(mod.START_OF_LIMIT_MS);
    expect(options.killSignal).toBe('SIGKILL');
  });
});
