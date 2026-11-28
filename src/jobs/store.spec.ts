import { describe, expect, it } from 'vitest';
import { listJobs, readJob, readStored, writeRecord } from './store.js';
import { harness, record } from './testing.js';

const dir = (id: string) => `/s/jobs/${id}`;
const jobFile = (id: string) => `${dir(id)}/job.json`;

describe('writeRecord', () => {
  it('writes job.json.tmp and renames it over job.json', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' });
    h.mem.log.length = 0;
    writeRecord(h.deps, record({ id: 'aaaaaaaa', state: 'running' }));
    expect(h.mem.log).toEqual([
      'write /s/jobs/aaaaaaaa/job.json.tmp',
      'rename /s/jobs/aaaaaaaa/job.json.tmp /s/jobs/aaaaaaaa/job.json'
    ]);
    expect(readStored(h.deps, 'aaaaaaaa')?.state).toBe('running');
  });
});

describe('readJob', () => {
  it('gives null for a job that does not exist', () => {
    const h = harness();
    expect(readJob(h.deps, 'aaaaaaaa')).toBeNull();
    h.mem.dirs.add('/s/jobs');
    expect(readJob(h.deps, 'aaaaaaaa')).toBeNull();
  });

  it('gives null for a job.json that does not parse', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' });
    h.mem.files.set(jobFile('aaaaaaaa'), Buffer.from('{"id":'));
    expect(readJob(h.deps, 'aaaaaaaa')).toBeNull();
    expect(readStored(h.deps, 'aaaaaaaa')).toBeNull();
  });

  it("keeps the record's own runnerPid", () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 }, '9');
    h.alive.add(7);
    const job = readJob(h.deps, 'aaaaaaaa');
    expect(job?.runnerPid).toBe(7);
    expect(job?.state).toBe('running');
  });

  it("takes the pid from runner.pid while the record's is null", () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', runnerPid: null }, '4001\n');
    h.alive.add(4001);
    const job = readJob(h.deps, 'aaaaaaaa');
    expect(job?.runnerPid).toBe(4001);
    expect(job?.state).toBe('queued');
  });

  it.each(['', 'abc', '12x'])('counts runner.pid %j as no pid', (text) => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' }, text);
    const job = readJob(h.deps, 'aaaaaaaa');
    expect(job?.runnerPid).toBeNull();
    expect(job?.state).toBe('queued');
  });

  it('counts a missing runner.pid as no pid, and the job is not lost', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' });
    const job = readJob(h.deps, 'aaaaaaaa');
    expect(job?.runnerPid).toBeNull();
    expect(job?.state).toBe('queued');
  });

  it('reports a queued job whose runner.pid names a dead process as lost', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' }, '4001');
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
  });

  it('reports a running job whose runner is gone as lost', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 });
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
  });

  it('does not rewrite the record of a lost job', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 });
    h.mem.log.length = 0;
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(h.mem.log).toEqual([]);
    expect(readStored(h.deps, 'aaaaaaaa')?.state).toBe('running');
  });

  it('returns the final record when the job finishes between the read and the pid check', () => {
    const h = harness();
    const rec = h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 });
    h.deps.pidAlive = () => {
      writeRecord(h.deps, {
        ...rec,
        state: 'passed',
        exitCode: 0,
        finishedAt: h.clock.t
      });
      return false;
    };
    const job = readJob(h.deps, 'aaaaaaaa');
    expect(job?.state).toBe('passed');
    expect(job?.exitCode).toBe(0);
    expect(job?.runnerPid).toBe(7);
  });

  it('reports lost when the second read is still active, checking the pid once', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 });
    let calls = 0;
    h.deps.pidAlive = () => {
      calls++;
      return false;
    };
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(calls).toBe(1);
  });

  it('leaves a final state alone when the runner is gone', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'passed', runnerPid: 7 });
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('passed');
  });
});

describe('listJobs', () => {
  it('gives [] when jobsDir does not exist', () => {
    const h = harness();
    expect(listJobs(h.deps)).toEqual([]);
  });

  it('skips entries that are not whole jobs', () => {
    const h = harness();
    h.mem.dirs.add('/s/jobs');
    h.mem.dirs.add('/s/jobs/submit.lock');
    h.mem.dirs.add(dir('bbbbbbbb'));
    h.put({ id: 'cccccccc' });
    h.mem.files.set(jobFile('cccccccc'), Buffer.from('{"id":'));
    h.put({ id: 'dddddddd' });
    expect(listJobs(h.deps).map((j) => j.id)).toEqual(['dddddddd']);
  });

  it('filters by cwd', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', cwd: '/repo' });
    h.put({ id: 'bbbbbbbb', cwd: '/other' });
    expect(listJobs(h.deps, { cwd: '/other' }).map((j) => j.id)).toEqual(['bbbbbbbb']);
    expect(listJobs(h.deps)).toHaveLength(2);
  });

  it('keeps only queued and running jobs with active: true, leaving out a lost one', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'queued' });
    h.put({ id: 'bbbbbbbb', state: 'running', runnerPid: 7 });
    h.alive.add(7);
    h.put({ id: 'cccccccc', state: 'passed' });
    h.put({ id: 'dddddddd', state: 'running', runnerPid: 8 });
    expect(listJobs(h.deps, { active: true }).map((j) => j.id)).toEqual(['aaaaaaaa', 'bbbbbbbb']);
    expect(listJobs(h.deps)).toHaveLength(4);
  });

  it('orders by createdAt, then id', () => {
    const h = harness();
    h.put({ id: 'bbbbbbbb', createdAt: 5 });
    h.put({ id: 'aaaaaaaa', createdAt: 9 });
    h.put({ id: 'dddddddd', createdAt: 5 });
    h.put({ id: 'cccccccc', createdAt: 1 });
    expect(listJobs(h.deps).map((j) => j.id)).toEqual([
      'cccccccc',
      'bbbbbbbb',
      'dddddddd',
      'aaaaaaaa'
    ]);
  });
});
