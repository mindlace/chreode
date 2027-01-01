import { describe, expect, it } from 'vitest';
import { JOB_RETENTION_MS, JobRefused } from '../scheduler/contract/index.js';
import type { JobSpec } from '../scheduler/contract/index.js';
import { readJob, readStored, writeRecord } from './store.js';
import { submitJob } from './submit.js';
import { harness, record, type Harness } from './testing.js';
import { CANCEL_WAIT_MS } from './watch.js';

const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
  kind: 'signoff',
  cwd: '/repo',
  argv: ['--full'],
  head: 'abc',
  env: { A: '1' },
  ...over
});

describe('submitJob', () => {
  it('creates a job: record, empty output.log, runner, runner.pid', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    const { job, joined } = await submitJob(h.deps, spec());
    expect(joined).toBe(false);
    expect(job).toEqual({
      ...record({ id: 'aaaaaaaa', argv: ['--full'], createdAt: 1_000_000 }),
      runnerPid: 4001
    });
    expect(readStored(h.deps, 'aaaaaaaa')).toMatchObject({ state: 'queued', runnerPid: null });
    expect(h.mem.files.get('/s/jobs/aaaaaaaa/output.log')?.length).toBe(0);
    expect(h.mem.files.get('/s/jobs/aaaaaaaa/runner.pid')?.toString()).toBe('4001');
    expect(h.spawned).toMatchObject([{ id: 'aaaaaaaa', spec: spec() }]);
    expect(h.lock).toEqual({ paths: ['/s/jobs/submit'], held: false });
  });

  it('creates jobsDir with mode 0700 when it is missing', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    const calls: { p: string; options: unknown }[] = [];
    const real = h.deps.fs.mkdirSync;
    h.deps.fs = {
      ...h.deps.fs,
      mkdirSync: ((p: string, options?: unknown) => {
        calls.push({ p, options });
        return (real as (p: string, o?: unknown) => unknown)(p, options);
      }) as typeof real
    };
    await submitJob(h.deps, spec());
    expect(calls[0]).toEqual({ p: '/s/jobs', options: { recursive: true, mode: 0o700 } });
    expect(h.mem.dirs.has('/s/jobs')).toBe(true);
  });

  it('joins an active job with the same kind, cwd, argv and head', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa', 'bbbbbbbb');
    const first = await submitJob(h.deps, spec());
    const second = await submitJob(h.deps, spec());
    expect(second.joined).toBe(true);
    expect(second.job.id).toBe(first.job.id);
    expect(h.spawned).toHaveLength(1);
    expect(h.lock.held).toBe(false);
  });

  /** A runner that ends as cancelled at the first sleep after its SIGTERM. */
  const endsOnSigterm = (h: Harness, seen: { lockHeld: boolean }[] = []) => {
    h.deps.sleep = async (ms) => {
      h.clock.t += ms;
      seen.push({ lockHeld: h.lock.held });
      for (const { pid } of h.killed.splice(0)) h.alive.delete(pid);
    };
  };

  it.each([
    ['argv', { argv: ['--full', '-x'] }],
    ['argv order', { argv: ['-x', '--full'] }],
    ['head', { head: 'def' }],
    ['kind', { kind: 'check' as const }]
  ])('replaces the active job when its %s differs in the same cwd', async (_name, over) => {
    const h = harness();
    h.ids.push('aaaaaaaa', 'bbbbbbbb');
    await submitJob(h.deps, spec({ argv: ['--full'] }));
    const seen: { lockHeld: boolean }[] = [];
    endsOnSigterm(h, seen);
    const next = await submitJob(h.deps, spec(over));
    expect(next).toMatchObject({ joined: false, job: { id: 'bbbbbbbb' } });
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(seen).toEqual([{ lockHeld: false }]);
    expect(h.lock.held).toBe(false);
    expect(h.mem.files.get('/s/jobs/aaaaaaaa/output.log')?.toString()).toBe(
      `[chreode] cancelled: replaced by a new ${next.job.kind} in this worktree\n`
    );
  });

  const refusal =
    'job aaaaaaaa (signoff) is already active in this worktree; wait for it with: npx chreode wait aaaaaaaa';

  it('refuses, naming the job, when it has not ended within the cancel limit', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa', 'bbbbbbbb');
    await submitJob(h.deps, spec());
    const refused = submitJob(h.deps, spec({ head: 'def' }));
    await expect(refused).rejects.toBeInstanceOf(JobRefused);
    await expect(refused).rejects.toHaveProperty('message', refusal);
    expect(h.clock.t).toBe(1_000_000 + CANCEL_WAIT_MS);
    expect(h.killed).toEqual([{ pid: 4001, signal: 'SIGTERM' }]);
    expect(h.lock.held).toBe(false);
    expect(h.spawned).toHaveLength(1);
  });

  it('refuses when the runner cannot be signalled, and writes nothing into its output', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    await submitJob(h.deps, spec());
    h.deps.kill = () => {
      throw Object.assign(new Error('no'), { code: 'EPERM' });
    };
    await expect(submitJob(h.deps, spec({ head: 'def' }))).rejects.toThrow(refusal);
    expect(h.mem.files.get('/s/jobs/aaaaaaaa/output.log')?.length).toBe(0);
  });

  it('refuses rather than cancels a job an older chreode made, or for a dry run', async () => {
    const old = harness();
    old.put({ id: 'aaaaaaaa', argv: ['--full'], testing: undefined }, '7');
    old.alive.add(7);
    await expect(submitJob(old.deps, spec({ head: 'def' }))).rejects.toThrow(refusal);
    expect(old.killed).toEqual([]);

    const h = harness();
    h.ids.push('aaaaaaaa');
    await submitJob(h.deps, spec());
    await expect(submitJob(h.deps, spec({ argv: ['--dry-run'] }))).rejects.toThrow(refusal);
    expect(h.killed).toEqual([]);
  });

  it('allows a signoff in another cwd', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa', 'bbbbbbbb');
    await submitJob(h.deps, spec());
    const other = await submitJob(h.deps, spec({ cwd: '/other' }));
    expect(other.joined).toBe(false);
    expect(other.job.id).toBe('bbbbbbbb');
    expect(h.spawned).toHaveLength(2);
  });

  it('never joins or refuses a run job', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa', 'bbbbbbbb', 'cccccccc');
    await submitJob(h.deps, spec());
    const run = spec({ kind: 'run', head: null, argv: ['npm', 'test'] });
    const one = await submitJob(h.deps, run);
    const two = await submitJob(h.deps, run);
    expect([one.joined, two.joined]).toEqual([false, false]);
    expect(new Set([one.job.id, two.job.id, 'aaaaaaaa']).size).toBe(3);
    expect(h.spawned).toHaveLength(3);
  });

  it('does not join or refuse against a finished or lost job', async () => {
    const h = harness();
    h.ids.push('cccccccc');
    h.put({ id: 'aaaaaaaa', argv: ['--full'], state: 'passed', finishedAt: 1_000_000 });
    h.put({ id: 'bbbbbbbb', argv: ['--full'], state: 'running' }, '9999');
    // runner 9999 is not alive, so bbbbbbbb reads as lost
    expect(readJob(h.deps, 'bbbbbbbb')?.state).toBe('lost');
    const { job, joined } = await submitJob(h.deps, spec());
    expect(joined).toBe(false);
    expect(job.id).toBe('cccccccc');
  });

  it('deletes job directories that finished more than JOB_RETENTION_MS ago', async () => {
    const h = harness();
    const t = JOB_RETENTION_MS * 3;
    h.clock.t = t;
    h.ids.push('eeeeeeee');
    h.put({ id: 'aaaaaaaa', state: 'passed', cwd: '/x1', finishedAt: t - JOB_RETENTION_MS - 1 });
    h.put({ id: 'bbbbbbbb', state: 'failed', cwd: '/x2', finishedAt: t - JOB_RETENTION_MS });
    h.put({ id: 'cccccccc', state: 'running', cwd: '/x3', createdAt: 1 }, '4001');
    h.alive.add(4001);
    h.mem.dirs.add('/s/jobs/submit.lock');
    h.mem.dirs.add('/s/jobs/dddddddd');
    h.mem.files.set('/s/jobs/dddddddd/job.json', Buffer.from('{not json'));
    await submitJob(h.deps, spec());
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.mem.files.has('/s/jobs/aaaaaaaa/job.json')).toBe(false);
    expect(h.mem.dirs.has('/s/jobs/bbbbbbbb')).toBe(true);
    expect(h.mem.dirs.has('/s/jobs/cccccccc')).toBe(true);
    expect(h.mem.dirs.has('/s/jobs/submit.lock')).toBe(true);
    expect(h.mem.dirs.has('/s/jobs/dddddddd')).toBe(true);
    expect(h.mem.files.has('/s/jobs/dddddddd/job.json')).toBe(true);
  });

  it('removes nothing for a record whose id is not its directory, however old its finishedAt', async () => {
    const h = harness();
    const t = JOB_RETENTION_MS * 3;
    h.clock.t = t;
    h.ids.push('eeeeeeee');
    const old = t - JOB_RETENTION_MS - 1;
    for (const [dirName, id] of [
      ['aaaaaaaa', '../..'],
      ['bbbbbbbb', 'cccccccc']
    ]) {
      h.mem.dirs.add(`/s/jobs/${dirName}`);
      h.mem.files.set(
        `/s/jobs/${dirName}/job.json`,
        Buffer.from(JSON.stringify({ ...record({ id, state: 'passed' }), finishedAt: old }))
      );
    }
    await submitJob(h.deps, spec());
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(true);
    expect(h.mem.dirs.has('/s/jobs/bbbbbbbb')).toBe(true);
    expect(h.mem.files.has('/s/jobs/aaaaaaaa/job.json')).toBe(true);
    expect(h.mem.log.filter((l) => l.startsWith('rm '))).toEqual([]);
  });

  it('removes a lost job once it was created more than JOB_RETENTION_MS ago, and leaves a younger one', async () => {
    const h = harness();
    const t = JOB_RETENTION_MS * 3;
    h.clock.t = t;
    h.ids.push('eeeeeeee');
    // runner 9999 is not alive, so these read as lost; neither has a finishedAt
    h.put(
      { id: 'aaaaaaaa', state: 'running', cwd: '/x1', createdAt: t - JOB_RETENTION_MS - 1 },
      '9999'
    );
    h.put(
      { id: 'bbbbbbbb', state: 'running', cwd: '/x2', createdAt: t - JOB_RETENTION_MS },
      '9999'
    );
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    await submitJob(h.deps, spec());
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.mem.files.has('/s/jobs/aaaaaaaa/job.json')).toBe(false);
    expect(h.mem.dirs.has('/s/jobs/bbbbbbbb')).toBe(true);
  });

  it('neither refuses nor joins because of a lost job in the worktree', async () => {
    const h = harness();
    h.ids.push('cccccccc');
    h.put({ id: 'aaaaaaaa', state: 'running', kind: 'signoff', argv: ['--full'] }, '9999');
    h.put({ id: 'bbbbbbbb', state: 'running', kind: 'check', argv: ['--x'] }, '9999');
    const { job, joined } = await submitJob(h.deps, spec());
    expect(joined).toBe(false);
    expect(job.id).toBe('cccccccc');
    expect(h.spawned).toHaveLength(1);
  });

  it('keeps going when removing one expired directory fails', async () => {
    const h = harness();
    const t = JOB_RETENTION_MS * 3;
    h.clock.t = t;
    h.ids.push('eeeeeeee');
    const old = t - JOB_RETENTION_MS - 1;
    h.put({ id: 'aaaaaaaa', state: 'passed', cwd: '/x1', finishedAt: old });
    h.put({ id: 'bbbbbbbb', state: 'passed', cwd: '/x2', finishedAt: old });
    h.put({ id: 'cccccccc', state: 'passed', cwd: '/x3', finishedAt: old });
    const real = h.deps.fs.rmSync;
    h.deps.fs = {
      ...h.deps.fs,
      rmSync: ((p: string, options?: unknown) => {
        if (p === '/s/jobs/bbbbbbbb') throw new Error('EBUSY');
        return (real as (p: string, o?: unknown) => unknown)(p, options);
      }) as typeof real
    };
    const { job } = await submitJob(h.deps, spec());
    expect(job.id).toBe('eeeeeeee');
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.mem.dirs.has('/s/jobs/bbbbbbbb')).toBe(true);
    expect(h.mem.dirs.has('/s/jobs/cccccccc')).toBe(false);
    expect(h.lock.held).toBe(false);
  });

  it('draws a new id when the first names a directory', async () => {
    const h = harness();
    const old = h.put({ id: 'aaaaaaaa', state: 'passed', cwd: '/old', finishedAt: 1_000_000 });
    h.ids.push('aaaaaaaa', 'bbbbbbbb');
    const { job } = await submitJob(h.deps, spec());
    expect(job.id).toBe('bbbbbbbb');
    expect(readStored(h.deps, 'aaaaaaaa')).toEqual(old);
    expect(h.spawned.map((s) => s.id)).toEqual(['bbbbbbbb']);
  });

  it('writes job.json exactly once, before spawnRunner is called', async () => {
    const seen: unknown[] = [];
    const h = harness();
    h.ids.push('aaaaaaaa');
    h.deps.spawnRunner = () => {
      seen.push(readStored(h.deps, 'aaaaaaaa'));
      return 4001;
    };
    await submitJob(h.deps, spec());
    expect(seen).toEqual([
      record({ id: 'aaaaaaaa', argv: ['--full'], createdAt: 1_000_000, runnerPid: null })
    ]);
    expect(h.mem.log.filter((l) => l.endsWith(' /s/jobs/aaaaaaaa/job.json'))).toHaveLength(1);
  });

  it('keeps the final state of a runner that finishes inside spawnRunner', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    h.deps.spawnRunner = () => {
      const stored = readStored(h.deps, 'aaaaaaaa')!;
      writeRecord(h.deps, {
        ...stored,
        state: 'passed',
        exitCode: 0,
        finishedAt: h.clock.t,
        runnerPid: 4001
      });
      return 4001;
    };
    await submitJob(h.deps, spec());
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('passed');
  });
});

describe('submitJob failing', () => {
  const boom = new Error('boom');

  it('rejects with the original error when jobsDir cannot be created', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    h.mem.failNext('mkdirSync', '/s/jobs', boom);
    await expect(submitJob(h.deps, spec())).rejects.toBe(boom);
    expect(h.lock.paths).toEqual([]);
    expect(h.spawned).toEqual([]);
  });

  it('undoes a runner that cannot be started', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    h.deps.spawnRunner = () => {
      throw boom;
    };
    await expect(submitJob(h.deps, spec())).rejects.toBe(boom);
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.killed).toEqual([]);
    expect(h.lock.held).toBe(false);
  });

  it('closes the output descriptor when spawnRunner throws', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    const closed: number[] = [];
    const real = h.deps.fs.closeSync;
    h.deps.fs = {
      ...h.deps.fs,
      closeSync: (fd: number) => {
        closed.push(fd);
        real(fd);
      }
    };
    h.deps.spawnRunner = (_id, _spec, fd) => {
      expect(closed).toEqual([]);
      void fd;
      throw boom;
    };
    await expect(submitJob(h.deps, spec())).rejects.toBe(boom);
    expect(closed).toHaveLength(1);
  });

  it('kills the runner when closing the output descriptor throws after a good spawn', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    const closeError = new Error('close failed');
    h.deps.fs = {
      ...h.deps.fs,
      closeSync: () => {
        throw closeError;
      }
    };
    await expect(submitJob(h.deps, spec())).rejects.toBe(closeError);
    expect(h.killed).toEqual([{ pid: 4001, signal: 'SIGKILL' }]);
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.lock.held).toBe(false);
  });

  it('carries the spawn error when closing the descriptor throws too', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    h.deps.fs = {
      ...h.deps.fs,
      closeSync: () => {
        throw new Error('close failed');
      }
    };
    h.deps.spawnRunner = () => {
      throw boom;
    };
    await expect(submitJob(h.deps, spec())).rejects.toBe(boom);
    expect(h.killed).toEqual([]);
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.lock.held).toBe(false);
  });

  it('undoes a runner.pid that cannot be written', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    h.mem.failNext('writeFileSync', 'runner.pid', boom);
    await expect(submitJob(h.deps, spec())).rejects.toBe(boom);
    expect(h.killed).toEqual([{ pid: 4001, signal: 'SIGKILL' }]);
    expect(h.alive.size).toBe(0);
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.mem.files.has('/s/jobs/aaaaaaaa/job.json')).toBe(false);
    expect(h.lock.held).toBe(false);
  });

  it('carries the first error when the undoing throws too', async () => {
    const h = harness();
    h.ids.push('aaaaaaaa');
    h.mem.failNext('writeFileSync', 'runner.pid', boom);
    h.deps.kill = () => {
      throw new Error('kill failed');
    };
    await expect(submitJob(h.deps, spec())).rejects.toBe(boom);
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.lock.held).toBe(false);
  });

  it('rejects with the lock message and cause, not a JobRefused, when the lock cannot be taken', async () => {
    const lockError = new Error('locked out');
    const h = harness({
      lock: () => ({
        acquire: async () => {
          throw lockError;
        }
      })
    });
    h.ids.push('aaaaaaaa');
    const failed = submitJob(h.deps, spec());
    await expect(failed).rejects.toHaveProperty(
      'message',
      "could not take the job store's lock (/s/jobs/submit)"
    );
    await expect(failed).rejects.toHaveProperty('cause', lockError);
    await expect(failed).rejects.not.toBeInstanceOf(JobRefused);
    expect(h.mem.log).toEqual([]);
    expect(h.mem.dirs.has('/s/jobs/aaaaaaaa')).toBe(false);
    expect(h.spawned).toEqual([]);
  });
});
