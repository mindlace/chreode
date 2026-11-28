import { afterEach, describe, expect, it, vi } from 'vitest';
import * as mod from './index.js';
import { createJobs, defaultJobsDeps, type JobsDeps } from './index.js';
import { harness, sink } from './testing.js';

afterEach(() => {
  vi.unstubAllEnvs();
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

  it('startOf gives a time not later than now for this process, and null for no process', () => {
    const { startOf } = defaultJobsDeps();
    const mine = startOf(process.pid);
    expect(typeof mine).toBe('number');
    expect(Number.isFinite(mine)).toBe(true);
    expect(mine!).toBeLessThanOrEqual(Date.now());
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
});
