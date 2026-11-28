import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  fakeHistory,
  fakePolicy,
  fakeProbe,
  fakeSession,
  keyOf,
  memoryJobs,
  memoryLog
} from './fakes.js';
import { JobRefused } from './index.js';
import type {
  JobSpec,
  LogRecord,
  MachineSample,
  PolicyInput,
  TreeSample,
  UnitEstimate,
  UnitOutcome
} from './index.js';

const sample = (at: number): MachineSample => ({
  at,
  loadAvg1: 0,
  pressureLevel: 1,
  swapUsedBytes: null,
  swapOutPages: null,
  compressorBytes: null,
  freeBytes: 0,
  kernelCpuMs: null,
  kernelCores: null
});
const tree = (grantId: string): TreeSample => ({
  grantId,
  at: 0,
  processes: 1,
  rssBytes: 1,
  footprintBytes: null,
  cpuMs: null
});
const INPUT: PolicyInput = {
  now: 0,
  machine: { platform: 'darwin', cores: 1, totalMemBytes: 1 },
  sample: null,
  previousSample: null,
  running: [],
  waiting: [],
  lastAdmissionAt: null,
  params: {}
};
const STOP: LogRecord = { v: 1, at: 1, type: 'scheduler-stop', reason: 'idle' };
const NO_FOOTPRINT = { footprint: false };

describe('keyOf', () => {
  it('joins repo, label and variant with a space', () => {
    expect(keyOf({ repo: 'o/n', label: 'unit', variant: 'abc' })).toBe('o/n unit abc');
    expect(keyOf({ repo: 'o/n', label: 'unit', variant: '' })).toBe('o/n unit ');
  });
});

describe('fakeProbe', () => {
  it('returns its samples in order and repeats the last one', async () => {
    const probe = fakeProbe({
      machine: [sample(1), sample(2)],
      trees: [[tree('g1')], [tree('g2')]]
    });
    expect([await probe.machine(), await probe.machine(), await probe.machine()]).toEqual([
      sample(1),
      sample(2),
      sample(2)
    ]);
    expect([
      await probe.trees([], NO_FOOTPRINT),
      await probe.trees([], NO_FOOTPRINT),
      await probe.trees([], NO_FOOTPRINT)
    ]).toEqual([[tree('g1')], [tree('g2')], [tree('g2')]]);
  });

  it.each([{}, { machine: [], trees: [] }])(
    'with nothing scripted (%j), gives the idle sample and no trees',
    async (script) => {
      const probe = fakeProbe(script);
      expect(await probe.machine()).toEqual(sample(0));
      expect(await probe.trees([], NO_FOOTPRINT)).toEqual([]);
    }
  );
});

describe('fakePolicy', () => {
  it('is named fake, version 1, with no defaults', () => {
    expect(fakePolicy(() => ({}))).toMatchObject({ name: 'fake', version: 1, defaults: {} });
  });

  it('fills what its function leaves out', () => {
    expect(fakePolicy(() => ({})).decide(INPUT)).toEqual({
      admit: null,
      braked: [],
      reasons: {},
      recheckInMs: 5000
    });
  });

  it('keeps what its function returns, and hands it the input', () => {
    const seen: PolicyInput[] = [];
    const policy = fakePolicy((input) => {
      seen.push(input);
      return { admit: 'u1', braked: ['load'] };
    });
    expect(policy.decide(INPUT)).toEqual({
      admit: 'u1',
      braked: ['load'],
      reasons: {},
      recheckInMs: 5000
    });
    expect(seen).toEqual([INPUT]);
  });
});

describe('memoryLog', () => {
  it('keeps what is appended, in order', async () => {
    const log = memoryLog();
    log.append(STOP);
    log.append({ ...STOP, at: 2 });
    expect(log.records).toEqual([STOP, { ...STOP, at: 2 }]);
    await expect(log.close()).resolves.toBeUndefined();
  });
});

describe('fakeHistory', () => {
  it('looks estimates up by keyOf and records what it observes', () => {
    const estimate: UnitEstimate = {
      samples: 1,
      peakBytes: 1,
      durationMs: 1,
      soloDurationMs: null,
      cpuCores: null
    };
    const key = { repo: 'o/n', label: 'unit', variant: '' };
    const history = fakeHistory({ [keyOf(key)]: estimate });
    expect(history.estimate(key)).toBe(estimate);
    expect(history.estimate({ ...key, label: 'other' })).toBeNull();
    history.observe(STOP);
    expect(history.observed).toEqual([STOP]);
  });
});

describe('fakeSession', () => {
  const PASSED: UnitOutcome = { state: 'passed', exitCode: 0, durationMs: 1 };

  it('defaults to mode scheduled and an empty grant environment', async () => {
    const session = fakeSession();
    expect(session.mode).toBe('scheduled');
    expect((await session.acquire(0)).env).toEqual({});
    expect(fakeSession({ mode: 'inherited' }).mode).toBe('inherited');
  });

  it('grants every acquire at once and records it', async () => {
    const session = fakeSession({ env: { CHREODE_GRANT: 'x' } });
    const g1 = await session.acquire(0);
    const g2 = await session.acquire(0, { attempt: 2, exclusive: true, maxWaitMs: 600_000 });
    expect([g1.id, g2.id]).toEqual(['g1', 'g2']);
    expect(g1.env).toEqual({ CHREODE_GRANT: 'x' });
    expect(session.acquired).toEqual([
      { unitIndex: 0, attempt: 1, exclusive: false, maxWaitMs: null },
      { unitIndex: 0, attempt: 2, exclusive: true, maxWaitMs: 600_000 }
    ]);
  });

  it('records started and released, and answers the n-th release from coRan', async () => {
    const session = fakeSession({ coRan: [true] });
    const g1 = await session.acquire(0);
    g1.started(11, null);
    expect(await g1.release(PASSED)).toEqual({ coRan: true });
    const g2 = await session.acquire(1);
    expect(await g2.release(PASSED)).toEqual({ coRan: false });
    expect(session.started).toEqual([{ grantId: 'g1', rootPid: 11, pgid: null }]);
    expect(session.released).toEqual([
      { grantId: 'g1', outcome: PASSED },
      { grantId: 'g2', outcome: PASSED }
    ]);
  });

  it('rejects the acquire numbered rejectAcquire.at: recorded, no onWait, no grant id used', async () => {
    const error = new Error('cancelled');
    const texts: (string | null)[] = [];
    const session = fakeSession({
      rejectAcquire: { at: 1, error },
      waits: ['a'],
      onWait: (text) => texts.push(text)
    });
    expect((await session.acquire(0)).id).toBe('g1');
    await expect(session.acquire(1)).rejects.toBe(error);
    expect((await session.acquire(2)).id).toBe('g2');
    expect(session.acquired.map((a) => a.unitIndex)).toEqual([0, 1, 2]);
    expect(texts).toEqual(['a', null, 'a', null]);
  });

  it('with waits, calls onWait with each text and then null, on every acquire', async () => {
    const texts: (string | null)[] = [];
    const session = fakeSession({ waits: ['a', 'b'], onWait: (text) => texts.push(text) });
    await session.acquire(0);
    await session.acquire(1);
    expect(texts).toEqual(['a', 'b', null, 'a', 'b', null]);
  });

  it('records close', async () => {
    const session = fakeSession();
    expect(session.closed).toBe(false);
    await session.close();
    expect(session.closed).toBe(true);
  });

  it('grants an acquire made after close like any other; closed stays true', async () => {
    const session = fakeSession({ coRan: [false, true] });
    const g1 = await session.acquire(0);
    await session.close();
    const g2 = await session.acquire(1, { attempt: 2, exclusive: true, maxWaitMs: 5 });
    expect([g1.id, g2.id]).toEqual(['g1', 'g2']);
    expect(session.acquired).toEqual([
      { unitIndex: 0, attempt: 1, exclusive: false, maxWaitMs: null },
      { unitIndex: 1, attempt: 2, exclusive: true, maxWaitMs: 5 }
    ]);
    expect(session.closed).toBe(true);
    expect(await g1.release(PASSED)).toEqual({ coRan: false });
    expect(await g2.release(PASSED)).toEqual({ coRan: true });
    expect(session.closed).toBe(true);
  });

  it('rejects an acquire after close only when asked to with rejectAcquire', async () => {
    const error = new Error('closed');
    const session = fakeSession({ rejectAcquire: { at: 1, error } });
    await session.acquire(0);
    await session.close();
    await expect(session.acquire(1)).rejects.toBe(error);
    expect(session.closed).toBe(true);
  });
});

describe('memoryJobs', () => {
  const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
    kind: 'signoff',
    cwd: '/repo',
    argv: [],
    head: 'h1',
    env: {},
    ...over
  });
  const RUN = spec({ kind: 'run', head: null, argv: ['tsc'] });
  const watch = { waitMs: null, out: new PassThrough() };

  it('creates a running job with the id 00000001 and the initial fields', async () => {
    const jobs = memoryJobs();
    const { job, joined } = await jobs.submitJob(spec({ argv: ['--full'] }));
    expect(joined).toBe(false);
    expect(job).toEqual({
      id: '00000001',
      kind: 'signoff',
      cwd: '/repo',
      argv: ['--full'],
      head: 'h1',
      state: 'running',
      createdAt: 0,
      startedAt: 0,
      finishedAt: null,
      exitCode: null,
      runnerPid: null,
      waitingFor: null,
      steps: []
    });
    expect(jobs.readJob('00000001')).toEqual(job);
    expect((await jobs.submitJob(RUN)).job.id).toBe('00000002');
  });

  it('joins an active job with the same kind, cwd, argv and head', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    const again = await jobs.submitJob(spec());
    expect([again.joined, again.job.id]).toEqual([true, '00000001']);
    expect(jobs.listJobs()).toHaveLength(1);
  });

  it('refuses a different signoff or check in the same cwd, naming the active job', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    for (const other of [
      spec({ head: 'h2' }),
      spec({ argv: ['--full'] }),
      spec({ kind: 'check' })
    ]) {
      const refusal = await jobs.submitJob(other).catch((err: unknown) => err);
      expect(refusal).toBeInstanceOf(JobRefused);
      expect((refusal as Error).message).toBe('job 00000001 (signoff) is already active in /repo');
    }
    expect((await jobs.submitJob(spec({ cwd: '/other', head: 'h2' }))).joined).toBe(false);
  });

  it('never joins or refuses a run job, and a run job blocks nothing', async () => {
    const jobs = memoryJobs();
    const a = await jobs.submitJob(RUN);
    const b = await jobs.submitJob(RUN);
    expect([a.joined, b.joined, a.job.id, b.job.id]).toEqual([
      false,
      false,
      '00000001',
      '00000002'
    ]);
    expect((await jobs.submitJob(spec())).job.id).toBe('00000003');
    expect((await jobs.submitJob(RUN)).job.id).toBe('00000004');
  });

  it('with failSubmit, rejects every submit with that error and creates nothing', async () => {
    const error = new Error('EACCES');
    const jobs = memoryJobs({ failSubmit: error });
    await expect(jobs.submitJob(spec())).rejects.toBe(error);
    await expect(jobs.submitJob(RUN)).rejects.toBe(error);
    expect(jobs.listJobs()).toEqual([]);
  });

  it('finish lays its patch over the record and resolves every watcher', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    let done = 0;
    const watchers = [1, 2].map(() =>
      jobs.watchJob('00000001', watch).then((record) => {
        done += 1;
        return record;
      })
    );
    await Promise.resolve();
    expect(done).toBe(0);
    jobs.finish('00000001', { state: 'passed', exitCode: 0, finishedAt: 5 });
    const records = await Promise.all(watchers);
    expect(records.map((r) => [r.id, r.state, r.exitCode, r.finishedAt, r.cwd])).toEqual([
      ['00000001', 'passed', 0, 5, '/repo'],
      ['00000001', 'passed', 0, 5, '/repo']
    ]);
    expect(jobs.readJob('00000001')).toEqual(records[0]);
  });

  it('watchJob with a waitMs resolves at once with the job as it is', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    expect((await jobs.watchJob('00000001', { ...watch, waitMs: 5000 })).state).toBe('running');
  });

  it('watchJob on a job already final resolves at once and writes nothing to out', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    jobs.finish('00000001', { state: 'failed', exitCode: 1 });
    const out = new PassThrough();
    expect(await jobs.watchJob('00000001', { waitMs: null, out })).toMatchObject({
      state: 'failed',
      exitCode: 1
    });
    expect(out.read()).toBeNull();
  });

  it('cancelJob cancels an active job, resolves its watchers, and leaves a final job alone', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    const watching = jobs.watchJob('00000001', watch);
    const cancelled = await jobs.cancelJob('00000001');
    expect(cancelled).toMatchObject({ state: 'cancelled', exitCode: 130, finishedAt: 0 });
    expect(await watching).toEqual(cancelled);

    await jobs.submitJob(spec());
    jobs.finish('00000002', { state: 'passed', exitCode: 0, finishedAt: 9 });
    expect(await jobs.cancelJob('00000002')).toMatchObject({
      state: 'passed',
      exitCode: 0,
      finishedAt: 9
    });
  });

  it('a finished or cancelled job no longer blocks or joins a new one', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    jobs.finish('00000001', { state: 'passed', exitCode: 0 });
    expect(await jobs.submitJob(spec())).toMatchObject({ joined: false, job: { id: '00000002' } });
    await jobs.cancelJob('00000002');
    expect(await jobs.submitJob(spec({ head: 'h2' }))).toMatchObject({
      joined: false,
      job: { id: '00000003' }
    });
  });

  it('for an unknown id: watchJob and cancelJob reject, finish throws, readJob is null', async () => {
    const jobs = memoryJobs();
    await expect(jobs.watchJob('nope', watch)).rejects.toThrow();
    await expect(jobs.cancelJob('nope')).rejects.toThrow();
    expect(() => jobs.finish('nope', { state: 'passed' })).toThrow();
    expect(jobs.readJob('nope')).toBeNull();
  });

  it('listJobs filters by an equal cwd and by active state, in creation order', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    await jobs.submitJob(spec({ cwd: '/other' }));
    await jobs.submitJob(RUN);
    jobs.finish('00000001', { state: 'passed', exitCode: 0 });
    const ids = (opts?: { cwd?: string; active?: boolean }) => jobs.listJobs(opts).map((j) => j.id);
    expect(ids()).toEqual(['00000001', '00000002', '00000003']);
    expect(ids({ cwd: '/repo' })).toEqual(['00000001', '00000003']);
    expect(ids({ active: true })).toEqual(['00000002', '00000003']);
    expect(ids({ cwd: '/repo', active: true })).toEqual(['00000003']);
    expect(ids({ cwd: '/re' })).toEqual([]);
  });

  it('watchJob resolves at once with the job as it is when its signal aborts', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    const controller = new AbortController();
    let done = false;
    const watching = jobs
      .watchJob('00000001', { ...watch, signal: controller.signal })
      .then((record) => {
        done = true;
        return record;
      });
    await Promise.resolve();
    expect(done).toBe(false);
    controller.abort();
    const record = await watching;
    expect(done).toBe(true);
    expect(record).toMatchObject({ id: '00000001', state: 'running' });
    expect(jobs.readJob('00000001')?.state).toBe('running');
  });

  it('watchJob with a signal that has already aborted resolves at once', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    const controller = new AbortController();
    controller.abort();
    const record = await jobs.watchJob('00000001', { ...watch, signal: controller.signal });
    expect(record).toMatchObject({ id: '00000001', state: 'running' });
  });

  it('a watcher resolved by its signal is not resolved again and other watchers still are', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    const controller = new AbortController();
    const aborted = jobs.watchJob('00000001', { ...watch, signal: controller.signal });
    const other = jobs.watchJob('00000001', watch);
    controller.abort();
    expect((await aborted).state).toBe('running');
    jobs.finish('00000001', { state: 'passed', exitCode: 0, finishedAt: 5 });
    expect((await other).state).toBe('passed');
    expect((await aborted).state).toBe('running');
    controller.abort();
  });

  it('a signal that has not aborted does not stop finish from resolving the watcher', async () => {
    const jobs = memoryJobs();
    await jobs.submitJob(spec());
    const controller = new AbortController();
    const watching = jobs.watchJob('00000001', { ...watch, signal: controller.signal });
    jobs.finish('00000001', { state: 'passed', exitCode: 0 });
    expect((await watching).state).toBe('passed');
    controller.abort();
  });
});
