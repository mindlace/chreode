import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schedulerPaths } from './paths.js';

const home = vi.hoisted(() => ({ lookup: null as null | (() => string) }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => (home.lookup ? home.lookup() : actual.homedir());
  return { ...actual, homedir, default: { ...actual, homedir } };
});
afterEach(() => {
  home.lookup = null;
});

const DIR = { CHREODE_SCHEDULER_DIR: '/s' };
const enabled = (env: NodeJS.ProcessEnv) => schedulerPaths(env).schedulerEnabled;

describe('schedulerPaths', () => {
  it('gives the default paths', () => {
    const dir = join(homedir(), '.chreode', 'scheduler');
    expect(schedulerPaths({})).toEqual({
      dir,
      socket: join(dir, 'sock'),
      logDir: join(dir, 'log'),
      telemetryDir: join(dir, 'telemetry'),
      jobsDir: join(dir, 'jobs'),
      policyFile: join(dir, 'policy.json'),
      daemonLog: join(dir, 'daemon.log'),
      leaderLock: join(tmpdir(), 'chreode-signoff.lock'),
      schedulerEnabled: Buffer.byteLength(join(dir, 'sock')) <= 100,
      idleExit: false
    });
  });

  it('moves everything under CHREODE_SCHEDULER_DIR', () => {
    expect(schedulerPaths(DIR)).toMatchObject({
      dir: '/s',
      socket: '/s/sock',
      logDir: '/s/log',
      telemetryDir: '/s/telemetry',
      jobsDir: '/s/jobs',
      policyFile: '/s/policy.json',
      daemonLog: '/s/daemon.log',
      leaderLock: '/s/leader.lock',
      schedulerEnabled: true,
      idleExit: true
    });
  });

  it('CHREODE_LOCK_PATH is the leader lock, and alone it means no scheduler', () => {
    expect(schedulerPaths({ CHREODE_LOCK_PATH: '/l' })).toMatchObject({
      leaderLock: '/l',
      schedulerEnabled: false
    });
    expect(schedulerPaths({ ...DIR, CHREODE_LOCK_PATH: '/l' })).toMatchObject({
      leaderLock: '/l',
      schedulerEnabled: true
    });
  });

  it('CHREODE_NO_SCHEDULER turns the scheduler off only when it is exactly 1', () => {
    expect(enabled({ ...DIR, CHREODE_NO_SCHEDULER: '1' })).toBe(false);
    expect(enabled({ ...DIR, CHREODE_NO_SCHEDULER: '0' })).toBe(true);
    expect(enabled({ ...DIR, CHREODE_NO_SCHEDULER: 'true' })).toBe(true);
  });

  it('a socket path over 100 bytes turns the scheduler off', () => {
    expect(enabled({ CHREODE_SCHEDULER_DIR: `/${'d'.repeat(94)}` })).toBe(true);
    expect(enabled({ CHREODE_SCHEDULER_DIR: `/${'d'.repeat(95)}` })).toBe(false);
    expect(enabled({ CHREODE_SCHEDULER_DIR: `/${'é'.repeat(48)}` })).toBe(false);
  });

  it.each([
    ['true', false],
    ['1', false],
    ['FALSE', false],
    ['', true],
    ['false', true],
    ['0', true]
  ])('CI=%j without a scheduler directory gives schedulerEnabled %s', (CI, expected) => {
    expect(enabled({})).toBe(true);
    expect(enabled({ CI })).toBe(expected);
  });

  it('CI beside CHREODE_SCHEDULER_DIR leaves the scheduler on', () => {
    expect(enabled({ ...DIR, CI: 'true' })).toBe(true);
  });

  it('treats an empty CHREODE_SCHEDULER_DIR or CHREODE_LOCK_PATH as not set', () => {
    expect(schedulerPaths({ CHREODE_SCHEDULER_DIR: '', CHREODE_LOCK_PATH: '' })).toEqual(
      schedulerPaths({})
    );
    expect(schedulerPaths({ CHREODE_SCHEDULER_DIR: '' })).toEqual(schedulerPaths({}));
    expect(schedulerPaths({ CHREODE_LOCK_PATH: '' })).toEqual(schedulerPaths({}));
    expect(enabled({ CHREODE_SCHEDULER_DIR: '', CHREODE_LOCK_PATH: '/l' })).toBe(false);
    expect(enabled({ CHREODE_SCHEDULER_DIR: '/s', CHREODE_LOCK_PATH: '', CI: 'true' })).toBe(true);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('no home');
      }
    ],
    ['gives an empty string', () => '']
  ])('survives a home directory lookup that %s', (_name, lookup) => {
    home.lookup = lookup;
    const dir = join(tmpdir(), 'chreode-scheduler');
    expect(schedulerPaths({})).toMatchObject({
      dir,
      socket: join(dir, 'sock'),
      leaderLock: join(tmpdir(), 'chreode-signoff.lock'),
      schedulerEnabled: true
    });
    const withFailingLookup = schedulerPaths(DIR);
    home.lookup = null;
    expect(withFailingLookup).toEqual(schedulerPaths(DIR));
  });

  it('uses a CHREODE_SCHEDULER_DIR or CHREODE_LOCK_PATH as given, with no ~ expansion', () => {
    expect(
      schedulerPaths({ CHREODE_SCHEDULER_DIR: '~/sched', CHREODE_LOCK_PATH: '~/l' })
    ).toMatchObject({
      dir: '~/sched',
      socket: '~/sched/sock',
      leaderLock: '~/l'
    });
  });
});
