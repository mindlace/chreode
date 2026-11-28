import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { JobRecord, JobsApi, StepResult, WatchIo } from '../scheduler/contract/index.js';
import { exitCodeFor, lostMessage, pendingMessage, reportOf, watchToEnd } from './commands.js';

function sink(): { stream: Writable; text(): string } {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, done) {
      text += String(chunk);
      done();
    }
  });
  return { stream, text: () => text };
}

function io(
  over: Partial<WatchIo> = {}
): WatchIo & { out(): string; err(): string; sigint(): void; handlers(): number } {
  const out = sink();
  const err = sink();
  const fns = new Set<() => void>();
  return {
    stdout: out.stream,
    stderr: err.stream,
    stdinIsTerminal: false,
    onSigint(fn) {
      fns.add(fn);
      return () => {
        fns.delete(fn);
      };
    },
    ...over,
    out: out.text,
    err: err.text,
    sigint: () => {
      for (const fn of [...fns]) fn();
    },
    handlers: () => fns.size
  };
}

function stubApi(over: Partial<JobsApi>): JobsApi {
  const notStubbed = () => {
    throw new Error('not stubbed');
  };
  return {
    submitJob: notStubbed,
    watchJob: notStubbed,
    cancelJob: notStubbed,
    readJob: notStubbed,
    listJobs: notStubbed,
    ...over
  };
}

function job(over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'aaaaaaaa',
    kind: 'signoff',
    cwd: '/repo',
    argv: [],
    head: null,
    state: 'passed',
    createdAt: 0,
    startedAt: 0,
    finishedAt: 1,
    exitCode: 0,
    runnerPid: null,
    waitingFor: null,
    steps: [],
    ...over
  };
}

const step: StepResult = {
  label: 'lint',
  outcome: 'passed',
  exitCode: 0,
  durationMs: 5,
  waitMs: 0,
  rerun: null
};

function watching(record: JobRecord, output = 'step output\n'): JobsApi {
  return stubApi({
    watchJob: async (_id, opts) => {
      opts.out.write(output);
      return record;
    }
  });
}

describe('exitCodeFor', () => {
  it.each([
    [{ state: 'passed', exitCode: 0 }, 0],
    [{ state: 'failed', exitCode: 3 }, 3],
    [{ state: 'failed', exitCode: null }, 1],
    [{ state: 'cancelled', exitCode: 130 }, 130],
    [{ state: 'cancelled', exitCode: null }, 130],
    [{ state: 'lost', exitCode: null }, 1],
    [{ state: 'queued', exitCode: null }, 75],
    [{ state: 'running', exitCode: null }, 75]
  ] as const)('%j gives %i', (over, code) => expect(exitCodeFor(job(over))).toBe(code));
});

describe('pendingMessage', () => {
  it('names the job, its kind, its state and what it waits for', () => {
    expect(pendingMessage(job({ state: 'running', waitingFor: 'memory is short' }))).toBe(
      '[chreode] job aaaaaaaa (signoff) is still running: memory is short\n' +
        '[chreode] to keep waiting: npx chreode wait aaaaaaaa'
    );
  });
  it('ends the first line after the state when waitingFor is null', () => {
    expect(pendingMessage(job({ state: 'queued', waitingFor: null }))).toBe(
      '[chreode] job aaaaaaaa (signoff) is still queued\n[chreode] to keep waiting: npx chreode wait aaaaaaaa'
    );
  });
});

it('lostMessage is the lost line', () => {
  expect(lostMessage(job({ state: 'lost' }))).toBe(
    '[chreode] job aaaaaaaa was lost: its runner is gone. Its output so far is above.'
  );
});

it('reportOf gives the steps with the exit code the watcher exits with', () => {
  expect(reportOf(job({ state: 'cancelled', exitCode: 143, steps: [step] }))).toEqual({
    exitCode: 130,
    steps: [step]
  });
});

describe('watchToEnd', () => {
  it('passes waitMs to watchJob and copies the output to stdout', async () => {
    const calls: Array<[string, { waitMs: number | null; out: unknown }]> = [];
    const i = io();
    const api = stubApi({
      watchJob: async (id, opts) => {
        calls.push([id, opts]);
        opts.out.write('hello\n');
        return job();
      }
    });
    expect(await watchToEnd('aaaaaaaa', { waitMs: 500, json: null }, i, api)).toBe(0);
    expect(calls).toEqual([['aaaaaaaa', { waitMs: 500, out: i.stdout }]]);
    expect(i.out()).toBe('hello\n');
    expect(i.err()).toBe('');
  });

  it("returns the job's exit code for a failed job", async () => {
    const i = io();
    const api = watching(job({ state: 'failed', exitCode: 3 }));
    expect(await watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api)).toBe(3);
    expect(i.err()).toBe('');
  });

  it('writes the pending message to stderr and returns EXIT_PENDING for a job still active', async () => {
    const running = job({ state: 'running', exitCode: null, waitingFor: 'memory is short' });
    const i = io();
    const code = await watchToEnd('aaaaaaaa', { waitMs: 100, json: null }, i, watching(running));
    expect(code).toBe(75);
    expect(i.err()).toBe(pendingMessage(running) + '\n');
  });

  it('writes the lost line to stderr and returns 1 for a lost job', async () => {
    const lost = job({ state: 'lost', exitCode: null });
    const i = io();
    expect(await watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, watching(lost))).toBe(1);
    expect(i.err()).toBe(lostMessage(lost) + '\n');
    expect(i.out()).toBe('step output\n');
  });

  it('with json record: output to stderr, the record as one JSON line on stdout', async () => {
    const record = job({ state: 'failed', exitCode: 2, steps: [step] });
    const i = io();
    expect(
      await watchToEnd('aaaaaaaa', { waitMs: null, json: 'record' }, i, watching(record))
    ).toBe(2);
    expect(i.out().endsWith('\n')).toBe(true);
    expect(i.out().trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(i.out())).toEqual(record);
    expect(i.err()).toBe('step output\n');
  });

  it('with json report: output to stderr, reportOf(job) as JSON on stdout', async () => {
    const record = job({ state: 'cancelled', exitCode: 143, steps: [step] });
    const i = io();
    expect(
      await watchToEnd('aaaaaaaa', { waitMs: null, json: 'report' }, i, watching(record))
    ).toBe(130);
    expect(i.out()).toBe(JSON.stringify(reportOf(record)) + '\n');
    expect(i.err()).toBe('step output\n');
  });

  it('with json set, a job still active writes the pending message and no JSON', async () => {
    const queued = job({ state: 'queued', exitCode: null });
    for (const json of ['record', 'report'] as const) {
      const i = io();
      expect(await watchToEnd('aaaaaaaa', { waitMs: 1, json }, i, watching(queued, ''))).toBe(75);
      expect(i.out()).toBe('');
      expect(i.err()).toBe(pendingMessage(queued) + '\n');
    }
  });

  it('with json record, a lost job writes the lost line and then the record', async () => {
    const lost = job({ state: 'lost', exitCode: null });
    const order: string[] = [];
    const tag = (name: string) =>
      new Writable({
        write(chunk, _enc, done) {
          order.push(`${name}:${String(chunk)}`);
          done();
        }
      });
    const i = io({ stdout: tag('out'), stderr: tag('err') });
    const api = watching(lost, 'partial\n');
    expect(await watchToEnd('aaaaaaaa', { waitMs: null, json: 'record' }, i, api)).toBe(1);
    expect(order).toEqual([
      'err:partial\n',
      `err:${lostMessage(lost)}\n`,
      `out:${JSON.stringify(lost)}\n`
    ]);
  });

  it('at a terminal, SIGINT cancels the job through the API and returns 130', async () => {
    const cancelled: string[] = [];
    const api = stubApi({
      watchJob: () => new Promise(() => {}),
      cancelJob: async (id) => {
        cancelled.push(id);
        return job({ state: 'cancelled', exitCode: 130 });
      }
    });
    const i = io({ stdinIsTerminal: true });
    const done = watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api);
    expect(i.handlers()).toBe(1);
    i.sigint();
    expect(await done).toBe(130);
    expect(cancelled).toEqual(['aaaaaaaa']);
    expect(i.handlers()).toBe(0);
    expect(i.out() + i.err()).toBe('');
  });

  it('at a terminal, removes the handler when the watch ends by itself', async () => {
    const i = io({ stdinIsTerminal: true });
    const seen: number[] = [];
    const api = stubApi({
      watchJob: async () => {
        seen.push(i.handlers());
        return job();
      }
    });
    expect(await watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api)).toBe(0);
    expect(seen).toEqual([1]);
    expect(i.handlers()).toBe(0);
  });

  it('at a terminal, removes the handler when the watch rejects', async () => {
    const i = io({ stdinIsTerminal: true });
    const api = stubApi({ watchJob: () => Promise.reject(new Error('boom')) });
    await expect(watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api)).rejects.toThrow(
      'boom'
    );
    expect(i.handlers()).toBe(0);
  });

  it('without a terminal, registers no SIGINT handler', async () => {
    let registered = 0;
    const i = io({
      stdinIsTerminal: false,
      onSigint: () => {
        registered++;
        return () => {};
      }
    });
    await watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, watching(job()));
    expect(registered).toBe(0);
  });

  it('passes on a rejection from watchJob', async () => {
    const api = stubApi({ watchJob: () => Promise.reject(new Error('no such job')) });
    await expect(watchToEnd('aaaaaaaa', { waitMs: null, json: null }, io(), api)).rejects.toThrow(
      'no such job'
    );
  });
});
