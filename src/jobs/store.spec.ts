import { describe, expect, it } from 'vitest';
import {
  listJobs,
  QUEUED_LIMIT_MS,
  readJob,
  readStored,
  START_SLACK_MS,
  writeRecord
} from './store.js';
import { harness, record, type Harness } from './testing.js';

const dir = (id: string) => `/s/jobs/${id}`;
const jobFile = (id: string) => `${dir(id)}/job.json`;

/** Counts the paths readFileSync is called with, keeping its behaviour. */
function countReads(h: Harness): string[] {
  const seen: string[] = [];
  const read = h.deps.fs.readFileSync;
  h.deps.fs = {
    ...h.deps.fs,
    readFileSync: ((p: string, o?: unknown) => {
      seen.push(p);
      return (read as (p: string, o?: unknown) => unknown)(p, o);
    }) as typeof read
  };
  return seen;
}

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

describe('the job id form', () => {
  it.each(['../x', 'AAAAAAAA', 'aaaaaaa', 'aaaaaaaaa', 'aaaaaaag', '', 'aaaa/aaa', '.'])(
    'readJob gives null for %j without touching the file system',
    (id) => {
      const h = harness();
      h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 });
      h.alive.add(7);
      // A whole job where '../x' would lead, so a read through it would find one.
      h.mem.dirs.add('/s/x');
      h.mem.files.set('/s/x/job.json', Buffer.from(JSON.stringify(record({ id: 'x' }))));
      const seen = countReads(h);
      let pidChecks = 0;
      h.deps.pidAlive = () => {
        pidChecks++;
        return true;
      };
      expect(readJob(h.deps, id)).toBeNull();
      expect(seen).toEqual([]);
      expect(pidChecks).toBe(0);
    }
  );

  it('listJobs passes over an entry named submit.lock, or any other name that is not a job id', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' });
    for (const name of ['submit.lock', 'AAAAAAAA', 'bbbbbbbbb']) {
      h.mem.dirs.add(dir(name));
      h.mem.files.set(jobFile(name), Buffer.from(JSON.stringify(record({ id: name }))));
    }
    const seen = countReads(h);
    expect(listJobs(h.deps).map((j) => j.id)).toEqual(['aaaaaaaa']);
    expect(seen.filter((p) => !p.startsWith(dir('aaaaaaaa')))).toEqual([]);
  });
});

describe('lost by start time', () => {
  const T = 1_700_000_000_000;

  function running(h: Harness, start: string | undefined, startOf: number | null) {
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 }, undefined, start);
    h.alive.add(7);
    if (startOf !== null) h.starts.set(7, startOf);
  }

  it.each([
    ['agree', T],
    ['differ by less than START_SLACK_MS', T + START_SLACK_MS - 1],
    ['differ by exactly START_SLACK_MS', T - START_SLACK_MS]
  ])('reads running when the two times %s', (_name, startOf) => {
    const h = harness();
    running(h, String(T), startOf);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
    expect(h.startCalls).toEqual([7]);
  });

  it.each([
    ['later', T + START_SLACK_MS + 1],
    ['earlier', T - START_SLACK_MS - 1]
  ])('reads lost when startOf is more than START_SLACK_MS %s', (_name, startOf) => {
    const h = harness();
    running(h, `${T}\n`, startOf);
    h.mem.log.length = 0;
    const job = readJob(h.deps, 'aaaaaaaa');
    expect(job?.state).toBe('lost');
    expect(job?.runnerPid).toBe(7);
    expect(h.mem.log).toEqual([]);
    expect(readStored(h.deps, 'aaaaaaaa')?.state).toBe('running');
  });

  it('applies to a queued job whose pid comes from runner.pid', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' }, '4001', String(T));
    h.alive.add(4001);
    h.starts.set(4001, T + 60_000);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a number', 'soon'],
    ['partly a number', '17x']
  ])('reads running when runner.start is %s', (_name, start) => {
    const h = harness();
    running(h, start, T + 60_000);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
  });

  it('reads running when startOf gives null', () => {
    const h = harness();
    running(h, String(T), null);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
    expect(h.startCalls).toEqual([7]);
  });

  it('reads lost by pid alone, without calling startOf, when no process has the pid', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 }, undefined, String(T));
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(h.startCalls).toEqual([]);
  });
});

describe('the start time memo', () => {
  const T = 1_700_000_000_000;

  it('calls startOf once across many readings of one job once it has both times', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 }, undefined, String(T));
    h.alive.add(7);
    h.starts.set(7, T);
    for (let i = 0; i < 5; i++) expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
    // The remembered verdict answers, whatever startOf would now say.
    h.starts.set(7, T + 60_000);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
    expect(listJobs(h.deps).map((j) => j.state)).toEqual(['running']);
    expect(h.startCalls).toEqual([7]);
  });

  it('remembers a disagreement as well', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 }, undefined, String(T));
    h.alive.add(7);
    h.starts.set(7, T + 60_000);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    h.starts.set(7, T);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(h.startCalls).toEqual([7]);
  });

  it('calls startOf again at each reading while it gives null, and remembers once it gives a time', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 }, undefined, String(T));
    h.alive.add(7);
    for (let i = 0; i < 3; i++) expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
    expect(h.startCalls).toEqual([7, 7, 7]);
    h.starts.set(7, T + 60_000);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(h.startCalls).toEqual([7, 7, 7, 7]);
  });

  it('looks again at the next reading while runner.start is missing', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 });
    h.alive.add(7);
    h.starts.set(7, T + 60_000);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
    h.mem.files.set(`${dir('aaaaaaaa')}/runner.start`, Buffer.from(String(T)));
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
  });

  it('checks again for another pid of the same job', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa' }, '7', String(T));
    h.alive.add(7);
    h.alive.add(8);
    h.starts.set(7, T);
    h.starts.set(8, T + 60_000);
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('queued');
    h.mem.files.set(`${dir('aaaaaaaa')}/runner.pid`, Buffer.from('8'));
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(h.startCalls).toEqual([7, 8]);
  });

  it('is not shared between two stores', () => {
    const a = harness();
    const b = harness();
    for (const h of [a, b]) {
      h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7 }, undefined, String(T));
      h.alive.add(7);
    }
    a.starts.set(7, T);
    b.starts.set(7, T + 60_000);
    expect(readJob(a.deps, 'aaaaaaaa')?.state).toBe('running');
    expect(readJob(b.deps, 'aaaaaaaa')?.state).toBe('lost');
    expect(b.startCalls).toEqual([7]);
  });
});

describe('lost by age', () => {
  const created = 1_000_000;

  it.each([
    ['with no runner pid', undefined],
    ['whose pid is alive', '4001']
  ])(
    'a queued job %s reads queued just inside QUEUED_LIMIT_MS and lost just past it',
    (_n, pid) => {
      const h = harness();
      h.put({ id: 'aaaaaaaa', createdAt: created }, pid);
      h.alive.add(4001);
      h.clock.t = created + QUEUED_LIMIT_MS;
      expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('queued');
      h.clock.t = created + QUEUED_LIMIT_MS + 1;
      h.mem.log.length = 0;
      expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('lost');
      expect(listJobs(h.deps, { active: true })).toEqual([]);
      expect(h.mem.log).toEqual([]);
      expect(readStored(h.deps, 'aaaaaaaa')?.state).toBe('queued');
    }
  );

  it('a running job of any age is not lost by age', () => {
    const h = harness();
    h.put({ id: 'aaaaaaaa', state: 'running', runnerPid: 7, createdAt: created });
    h.alive.add(7);
    h.clock.t = created + 1000 * QUEUED_LIMIT_MS;
    expect(readJob(h.deps, 'aaaaaaaa')?.state).toBe('running');
  });

  it('the limits are five minutes and five seconds', () => {
    expect(QUEUED_LIMIT_MS).toBe(5 * 60_000);
    expect(START_SLACK_MS).toBe(5_000);
  });
});

describe('a job.json whose id is not its directory', () => {
  const put = (h: Harness, dirName: string, id: unknown) => {
    h.mem.dirs.add(dir(dirName));
    h.mem.files.set(jobFile(dirName), Buffer.from(JSON.stringify(record({ id: id as string }))));
  };

  it.each(['../..', 'bbbbbbbb', '', 'AAAAAAAA'])('readJob gives null for id %j', (id) => {
    const h = harness();
    put(h, 'aaaaaaaa', id);
    expect(readJob(h.deps, 'aaaaaaaa')).toBeNull();
    expect(readStored(h.deps, 'aaaaaaaa')).toBeNull();
  });

  it('gives null for an id that is not a string', () => {
    const h = harness();
    h.mem.dirs.add(dir('aaaaaaaa'));
    h.mem.files.set(jobFile('aaaaaaaa'), Buffer.from('{"id":null,"state":"queued"}'));
    expect(readJob(h.deps, 'aaaaaaaa')).toBeNull();
  });

  it('listJobs leaves it out and keeps the others', () => {
    const h = harness();
    h.put({ id: 'cccccccc' });
    put(h, 'aaaaaaaa', '../..');
    put(h, 'bbbbbbbb', 'cccccccc');
    expect(listJobs(h.deps).map((j) => j.id)).toEqual(['cccccccc']);
  });
});
