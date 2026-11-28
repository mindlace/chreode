import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { JobState } from '../scheduler/contract/index.js';
import { jobDir, QUEUED_LIMIT_MS, writeRecord } from './store.js';
import { harness, record, sink, type Harness } from './testing.js';
import { cancelJob, watchJob } from './watch.js';

const ID = 'aaaaaaaa';

function finish(h: Harness, state: JobState, extra: { runnerPid?: number | null } = {}) {
  writeRecord(
    h.deps,
    record({ id: ID, state, exitCode: state === 'passed' ? 0 : 1, runnerPid: 7, ...extra })
  );
}

function writePid(h: Harness, pid: number) {
  h.mem.files.set(path.join(jobDir(h.deps, ID), 'runner.pid'), Buffer.from(String(pid)));
}

/** Replaces sleep so that each call advances the clock, then runs the next scripted step. */
function script(h: Harness, steps: (() => void)[]) {
  h.deps.sleep = async (ms) => {
    h.clock.t += ms;
    steps.shift()?.();
  };
}

describe('watchJob', () => {
  it('rejects when the job does not exist', async () => {
    const h = harness();
    await expect(watchJob(h.deps, ID, { waitMs: null, out: sink() })).rejects.toThrow(
      'no such job: aaaaaaaa'
    );
  });

  it('gives the no such job message with nothing at the start', async () => {
    const h = harness();
    await expect(watchJob(h.deps, ID, { waitMs: null, out: sink() })).rejects.toHaveProperty(
      'message',
      'no such job: aaaaaaaa'
    );
    await expect(cancelJob(h.deps, ID)).rejects.toHaveProperty('message', 'no such job: aaaaaaaa');
  });

  it('copies output from the first byte, in order, across several polls', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.append(ID, 'one\n');
    const steps = [
      () => h.append(ID, 'two\n'),
      () => h.append(ID, 'three\n'),
      () => writeRecord(h.deps, record({ id: ID, state: 'passed', exitCode: 0, runnerPid: 7 }))
    ];
    h.deps.sleep = async (ms) => {
      h.clock.t += ms;
      steps.shift()?.();
    };
    const out = sink();
    const job = await watchJob(h.deps, ID, { waitMs: null, out });
    expect(out.text()).toBe('one\ntwo\nthree\n');
    expect(job.state).toBe('passed');
    expect(h.clock.t).toBe(1_000_000 + 3 * 250);
  });

  it('copies output written together with the final state', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.append(ID, 'first\n');
    script(h, [
      () => {
        h.append(ID, 'last\n');
        finish(h, 'failed');
      }
    ]);
    const out = sink();
    const job = await watchJob(h.deps, ID, { waitMs: null, out });
    expect(out.text()).toBe('first\nlast\n');
    expect(job.state).toBe('failed');
  });

  it.each(['passed', 'failed', 'cancelled'] as const)(
    'resolves at once for a job already %s',
    async (state) => {
      const h = harness();
      h.put({ id: ID, state, exitCode: 0 });
      h.append(ID, 'whole log\n');
      const out = sink();
      const job = await watchJob(h.deps, ID, { waitMs: null, out });
      expect(job.state).toBe(state);
      expect(out.text()).toBe('whole log\n');
      expect(h.clock.t).toBe(1_000_000);
    }
  );

  it('resolves with state lost when the runner is gone', async () => {
    const h = harness();
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.append(ID, 'so far\n');
    const out = sink();
    const job = await watchJob(h.deps, ID, { waitMs: null, out });
    expect(job.state).toBe('lost');
    expect(out.text()).toBe('so far\n');
  });

  it('resolves with the active record when waitMs passes first', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    const job = await watchJob(h.deps, ID, { waitMs: 600, out: sink() });
    expect(job.state).toBe('running');
    expect(h.clock.t).toBe(1_000_000 + 750);
  });

  it('resolves after one round with waitMs 0', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.append(ID, 'so far\n');
    const out = sink();
    const job = await watchJob(h.deps, ID, { waitMs: 0, out });
    expect(job.state).toBe('running');
    expect(out.text()).toBe('so far\n');
    expect(h.clock.t).toBe(1_000_000);
  });

  it('keeps watching a queued job that has no pid yet', async () => {
    const h = harness();
    h.put({ id: ID });
    script(h, [() => {}, () => finish(h, 'passed')]);
    const job = await watchJob(h.deps, ID, { waitMs: null, out: sink() });
    expect(job.state).toBe('passed');
    expect(h.clock.t).toBe(1_000_000 + 2 * 250);
  });

  it('copies a multi-byte character split across two polls intact', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    const e = Buffer.from('é');
    h.append(ID, e.subarray(0, 1));
    script(h, [() => h.append(ID, e.subarray(1)), () => finish(h, 'passed')]);
    const out = sink();
    await watchJob(h.deps, ID, { waitMs: null, out });
    expect(out.text()).toBe('é');
  });

  it('treats a missing output.log as empty', async () => {
    const h = harness();
    h.put({ id: ID, state: 'passed', exitCode: 0 });
    h.mem.files.delete(path.join(jobDir(h.deps, ID), 'output.log'));
    const out = sink();
    const job = await watchJob(h.deps, ID, { waitMs: null, out });
    expect(job.state).toBe('passed');
    expect(out.text()).toBe('');
  });

  it('rejects when the job directory disappears during the watch', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    script(h, [() => h.deps.fs.rmSync(jobDir(h.deps, ID), { recursive: true, force: true })]);
    await expect(watchJob(h.deps, ID, { waitMs: null, out: sink() })).rejects.toThrow(
      'no such job: aaaaaaaa'
    );
  });
});

describe('watchJob with a signal', () => {
  it('ends at the next check when the signal aborts during a sleep', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.append(ID, 'before\n');
    const controller = new AbortController();
    script(h, [
      () => {
        controller.abort();
        h.append(ID, 'after\n');
      }
    ]);
    const out = sink();
    const job = await watchJob(h.deps, ID, { waitMs: 1_000, out, signal: controller.signal });
    expect(job.state).toBe('running');
    expect(out.text()).toBe('before\n');
    expect(h.clock.t).toBe(1_000_000 + 250);
  });

  it('resolves without copying anything when the signal is already aborted', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.append(ID, 'in the log\n');
    const out = sink();
    const job = await watchJob(h.deps, ID, {
      waitMs: 1_000,
      out,
      signal: AbortSignal.abort()
    });
    expect(job.state).toBe('running');
    expect(out.text()).toBe('');
    expect(h.clock.t).toBe(1_000_000);
  });

  it('still rejects for a job that does not exist', async () => {
    const h = harness();
    await expect(
      watchJob(h.deps, ID, { waitMs: 1_000, out: sink(), signal: AbortSignal.abort() })
    ).rejects.toThrow('no such job: aaaaaaaa');
  });
});

describe('cancelJob', () => {
  it('rejects when the job does not exist', async () => {
    const h = harness();
    await expect(cancelJob(h.deps, ID)).rejects.toThrow('no such job: aaaaaaaa');
  });

  it('rejects for an id that is not eight hex characters, as watchJob does', async () => {
    const h = harness();
    h.mem.dirs.add('/s/x');
    h.mem.files.set('/s/x/job.json', Buffer.from(JSON.stringify(record({ id: 'x' }))));
    await expect(cancelJob(h.deps, '../x')).rejects.toThrow('no such job: ../x');
    await expect(watchJob(h.deps, '../x', { waitMs: null, out: sink() })).rejects.toThrow(
      'no such job: ../x'
    );
    expect(h.killed).toEqual([]);
  });

  it('calls kill for nothing on a lost job whose pid another process has', async () => {
    const T = 1_700_000_000_000;
    const h = harness();
    h.put({ id: ID, state: 'running', runnerPid: 7 }, undefined, String(T));
    h.alive.add(7);
    h.starts.set(7, T + 60_000);
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('lost');
    expect(h.killed).toEqual([]);
    expect(h.clock.t).toBe(1_000_000);

    const old = harness();
    old.put({ id: ID }, '4001');
    old.alive.add(4001);
    old.clock.t += QUEUED_LIMIT_MS + 1;
    expect((await cancelJob(old.deps, ID)).state).toBe('lost');
    expect(old.killed).toEqual([]);
  });

  it('returns a final record unchanged and signals nothing', async () => {
    const h = harness();
    h.put({ id: ID, state: 'passed', exitCode: 0, runnerPid: 7 });
    h.alive.add(7);
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('passed');
    expect(h.killed).toEqual([]);
    expect(h.clock.t).toBe(1_000_000);
  });

  it('returns a lost record unchanged and signals nothing', async () => {
    const h = harness();
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('lost');
    expect(h.killed).toEqual([]);
  });

  it('sends SIGTERM to the runner pid and returns the record once it is final', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    script(h, [() => finish(h, 'cancelled')]);
    const job = await cancelJob(h.deps, ID);
    expect(h.killed).toEqual([{ pid: 7, signal: 'SIGTERM' }]);
    expect(job.state).toBe('cancelled');
  });

  it('uses the pid from runner.pid for a queued job', async () => {
    const h = harness();
    h.alive.add(4001);
    h.put({ id: ID }, '4001');
    script(h, [() => finish(h, 'cancelled', { runnerPid: 4001 })]);
    const job = await cancelJob(h.deps, ID);
    expect(h.killed).toEqual([{ pid: 4001, signal: 'SIGTERM' }]);
    expect(job.state).toBe('cancelled');
  });

  it('returns the still-active record after ten seconds', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('running');
    expect(h.clock.t).toBe(1_000_000 + 10_000);
  });

  it('does not reject when kill throws ESRCH', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.deps.kill = (pid, signal) => {
      h.killed.push({ pid, signal });
      h.alive.delete(pid);
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    };
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('lost');
    expect(h.killed).toEqual([{ pid: 7, signal: 'SIGTERM' }]);
  });

  it.each([
    ['EPERM', { code: 'EPERM' }],
    ['no code', {}]
  ])('rejects at once, leaving the job alone, when kill throws with %s', async (_name, props) => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    const thrown = Object.assign(new Error('operation not permitted'), props);
    h.deps.kill = (pid, signal) => {
      h.killed.push({ pid, signal });
      throw thrown;
    };
    const logBefore = [...h.mem.log];
    const stored = h.mem.files.get(path.join(jobDir(h.deps, ID), 'job.json'))!.toString();
    const err = await cancelJob(h.deps, ID).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toBe(
      'could not signal the runner of job aaaaaaaa (pid 7): operation not permitted'
    );
    expect(err!.cause).toBe(thrown);
    expect(h.clock.t).toBe(1_000_000);
    expect(h.killed).toHaveLength(1);
    expect(h.mem.log).toEqual(logBefore);
    expect(h.mem.files.get(path.join(jobDir(h.deps, ID), 'job.json'))!.toString()).toBe(stored);
  });

  it('signals once however many polls the watch takes', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    script(h, [() => {}, () => {}, () => finish(h, 'cancelled')]);
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('cancelled');
    expect(h.killed).toHaveLength(1);
    expect(h.clock.t).toBe(1_000_000 + 3 * 250);
  });

  it('signals a pid that appears during the watch, once', async () => {
    const h = harness();
    h.alive.add(4001);
    h.put({ id: ID });
    script(h, [() => {}, () => writePid(h, 4001), () => {}, () => finish(h, 'cancelled')]);
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('cancelled');
    expect(h.killed).toEqual([{ pid: 4001, signal: 'SIGTERM' }]);
  });

  it('sends no signal and returns the job still active when no pid appears in ten seconds', async () => {
    const h = harness();
    h.put({ id: ID });
    const job = await cancelJob(h.deps, ID);
    expect(job.state).toBe('queued');
    expect(h.killed).toEqual([]);
    expect(h.clock.t).toBe(1_000_000 + 10_000);
  });
});
