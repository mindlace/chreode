import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { JobRecord, JobsApi, StepResult, WatchIo } from '../scheduler/contract/index.js';
import {
  cancelCommand,
  defaultJobCommandDeps,
  exitCodeFor,
  formatAge,
  jobsCommand,
  lostMessage,
  pendingMessage,
  reportOf,
  waitCommand,
  watchToEnd
} from './commands.js';
import type { JobCommandDeps } from './commands.js';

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
    const calls: Array<[string, { waitMs: number | null; out: unknown; signal?: AbortSignal }]> =
      [];
    const i = io();
    const api = stubApi({
      watchJob: async (id, opts) => {
        calls.push([id, opts]);
        opts.out.write('hello\n');
        return job();
      }
    });
    expect(await watchToEnd('aaaaaaaa', { waitMs: 500, json: null }, i, api)).toBe(0);
    expect(calls).toEqual([
      ['aaaaaaaa', { waitMs: 500, out: i.stdout, signal: expect.any(AbortSignal) }]
    ]);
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

  it('at a terminal, a cancel that rejects after SIGINT writes the error line and returns 1', async () => {
    const message = 'could not signal the runner of job aaaaaaaa (pid 4242): kill EPERM';
    let watches = 0;
    const api = stubApi({
      watchJob: () => {
        watches++;
        return new Promise(() => {});
      },
      cancelJob: () => Promise.reject(new Error(message))
    });
    const i = io({ stdinIsTerminal: true });
    const done = watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api);
    i.sigint();
    expect(await done).toBe(1);
    expect(i.err()).toBe(`[chreode] ${message}\n`);
    expect(i.out()).toBe('');
    expect(i.handlers()).toBe(0);
    expect(watches).toBe(1);
  });

  it('at a terminal, a watch that rejects after the function returned is handled and changes nothing', async () => {
    let rejectWatch: (error: Error) => void = () => {};
    const watch = new Promise<JobRecord>((_resolve, reject) => {
      rejectWatch = reject;
    });
    const rejectionHandlers: unknown[] = [];
    const originalThen = watch.then.bind(watch);
    watch.then = ((onFulfilled: unknown, onRejected: unknown) => {
      if (typeof onRejected === 'function') rejectionHandlers.push(onRejected);
      return originalThen(onFulfilled as never, onRejected as never);
    }) as typeof watch.then;
    const api = stubApi({
      watchJob: () => watch,
      cancelJob: async () => job({ state: 'cancelled', exitCode: 130 })
    });
    const i = io({ stdinIsTerminal: true });
    const done = watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api);
    i.sigint();
    expect(await done).toBe(130);
    const out = i.out();
    const err = i.err();
    // Promise.race already handles a native rejection, so an unhandled-rejection report cannot show
    // the fix. This count guards the explicit no-op handler the spec requires: one from the race, one more.
    expect(rejectionHandlers.length).toBeGreaterThanOrEqual(2);
    rejectWatch(new Error('job directory removed'));
    await watch.catch(() => {});
    expect(i.out()).toBe(out);
    expect(i.err()).toBe(err);
    expect(i.handlers()).toBe(0);
  });

  it('gives watchJob an AbortSignal that is not aborted while it watches, with or without a terminal', async () => {
    for (const stdinIsTerminal of [true, false]) {
      const seen: Array<AbortSignal | undefined> = [];
      const aborted: boolean[] = [];
      const api = stubApi({
        watchJob: async (_id, opts) => {
          seen.push(opts.signal);
          aborted.push(opts.signal?.aborted ?? true);
          return job();
        }
      });
      const i = io({ stdinIsTerminal });
      await watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api);
      expect(seen[0]).toBeInstanceOf(AbortSignal);
      expect(aborted).toEqual([false]);
    }
  });

  it('at a terminal, SIGINT with a cancel that leaves the job active aborts the signal before returning 130', async () => {
    let signal: AbortSignal | undefined;
    const api = stubApi({
      watchJob: (_id, opts) => {
        signal = opts.signal;
        return new Promise(() => {});
      },
      cancelJob: async () => job({ state: 'running', exitCode: null })
    });
    const i = io({ stdinIsTerminal: true });
    const done = watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api);
    i.sigint();
    expect(await done).toBe(130);
    expect(signal?.aborted).toBe(true);
  });

  it('at a terminal, SIGINT with a cancel that rejects aborts the signal before returning 1', async () => {
    let signal: AbortSignal | undefined;
    const api = stubApi({
      watchJob: (_id, opts) => {
        signal = opts.signal;
        return new Promise(() => {});
      },
      cancelJob: () => Promise.reject(new Error('kill EPERM'))
    });
    const i = io({ stdinIsTerminal: true });
    const done = watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api);
    i.sigint();
    expect(await done).toBe(1);
    expect(signal?.aborted).toBe(true);
  });

  it('at a terminal, the signal is not aborted while the cancel is pending', async () => {
    let signal: AbortSignal | undefined;
    let finishCancel: (record: JobRecord) => void = () => {};
    let cancelStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      cancelStarted = resolve;
    });
    const api = stubApi({
      watchJob: (_id, opts) => {
        signal = opts.signal;
        return new Promise(() => {});
      },
      cancelJob: () => {
        cancelStarted();
        return new Promise<JobRecord>((resolve) => {
          finishCancel = resolve;
        });
      }
    });
    const i = io({ stdinIsTerminal: true });
    const done = watchToEnd('aaaaaaaa', { waitMs: null, json: null }, i, api);
    i.sigint();
    await started;
    expect(signal?.aborted).toBe(false);
    finishCancel(job({ state: 'cancelled', exitCode: 130 }));
    expect(await done).toBe(130);
    expect(signal?.aborted).toBe(true);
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

const ROOTS: Record<string, string | null> = {
  '/w': '/w',
  '/w/sub': '/w',
  '/w/other': '/w',
  '/w/nested': '/w/nested',
  '/gone': null,
  '/tmp/out': null
};

function deps(over: Partial<JobCommandDeps> = {}): JobCommandDeps & ReturnType<typeof io> {
  const i = io();
  return {
    api: stubApi({}),
    cwd: () => '/w/sub',
    root: (dir) => ROOTS[dir] ?? null,
    now: () => 10_000_000,
    ...i,
    io: i,
    ...over
  } as JobCommandDeps & ReturnType<typeof io>;
}

describe('waitCommand', () => {
  it('writes the error and returns 1 for a bad --wait', async () => {
    let reads = 0;
    const d = deps({
      api: stubApi({
        readJob: () => {
          reads++;
          return job();
        }
      })
    });
    expect(await waitCommand({ job: 'aaaaaaaa', wait: 'soon' }, null, d)).toBe(1);
    expect(d.err().startsWith('[chreode] ')).toBe(true);
    expect(d.err()).toContain('soon');
    expect(reads).toBe(0);
  });

  it('returns 1 with a message when the job does not exist', async () => {
    const d = deps({ api: stubApi({ readJob: () => null }) });
    expect(await waitCommand({ job: 'aaaaaaaa' }, null, d)).toBe(1);
    expect(d.err()).toBe('[chreode] no such job: aaaaaaaa\n');
  });

  it('watches with no limit by default', async () => {
    const limits: Array<number | null> = [];
    const d = deps({
      api: stubApi({
        readJob: () => job(),
        watchJob: async (_id, opts) => {
          limits.push(opts.waitMs);
          return job({ state: 'failed', exitCode: 3 });
        }
      })
    });
    expect(await waitCommand({ job: 'aaaaaaaa' }, null, d)).toBe(3);
    expect(limits).toEqual([null]);
  });

  it('passes the parsed --wait as the limit', async () => {
    const limits: Array<number | null> = [];
    const d = deps({
      api: stubApi({
        readJob: () => job(),
        watchJob: async (_id, opts) => {
          limits.push(opts.waitMs);
          return job();
        }
      })
    });
    expect(await waitCommand({ job: 'aaaaaaaa', wait: '2m' }, null, d)).toBe(0);
    expect(limits).toEqual([120_000]);
  });

  it('prints the record as JSON with --json', async () => {
    const record = job({ state: 'failed', exitCode: 2, steps: [step] });
    const d = deps({ api: { ...watching(record), readJob: () => record } });
    expect(await waitCommand({ job: 'aaaaaaaa', json: true }, null, d)).toBe(2);
    expect(JSON.parse(d.out())).toEqual(record);
  });

  it('returns EXIT_PENDING and the pending message when the limit passes', async () => {
    const running = job({ state: 'running', exitCode: null, waitingFor: 'memory is short' });
    const d = deps({ api: { ...watching(running, ''), readJob: () => running } });
    expect(await waitCommand({ job: 'aaaaaaaa', wait: '1s' }, null, d)).toBe(75);
    expect(d.err()).toBe(pendingMessage(running) + '\n');
  });
});

describe('cancelCommand', () => {
  it('returns 1 with a message when the job does not exist', async () => {
    let cancels = 0;
    const d = deps({
      api: stubApi({
        readJob: () => null,
        cancelJob: async () => {
          cancels++;
          return job();
        }
      })
    });
    expect(await cancelCommand({ job: 'aaaaaaaa' }, null, d)).toBe(1);
    expect(d.err()).toBe('[chreode] no such job: aaaaaaaa\n');
    expect(cancels).toBe(0);
  });

  it('writes the state after cancelling and returns 0', async () => {
    const d = deps({
      api: stubApi({
        readJob: () => job({ state: 'running' }),
        cancelJob: async () => job({ state: 'cancelled' })
      })
    });
    expect(await cancelCommand({ job: 'aaaaaaaa' }, null, d)).toBe(0);
    expect(d.out()).toBe('[chreode] job aaaaaaaa is cancelled\n');
  });

  it('writes the error line and returns 1 with no state line when the cancel rejects', async () => {
    const message = 'could not signal the runner of job aaaaaaaa (pid 4242): kill EPERM';
    const d = deps({
      api: stubApi({
        readJob: () => job({ state: 'running' }),
        cancelJob: () => Promise.reject(new Error(message))
      })
    });
    expect(await cancelCommand({ job: 'aaaaaaaa' }, null, d)).toBe(1);
    expect(d.err()).toBe(`[chreode] ${message}\n`);
    expect(d.out()).toBe('');
  });

  it('writes the state it got when the job did not stop in time', async () => {
    const d = deps({
      api: stubApi({
        readJob: () => job({ state: 'running' }),
        cancelJob: async () => job({ state: 'running' })
      })
    });
    expect(await cancelCommand({ job: 'aaaaaaaa' }, null, d)).toBe(0);
    expect(d.out()).toBe('[chreode] job aaaaaaaa is running\n');
  });
});

describe('formatAge', () => {
  it.each([
    [0, '0s'],
    [59_999, '59s'],
    [60_000, '1m'],
    [3_599_999, '59m'],
    [3_600_000, '1h'],
    [86_399_999, '23h'],
    [86_400_000, '1d'],
    [-5, '0s']
  ])('%i ms is %s', (ms, text) => expect(formatAge(ms)).toBe(text));
});

describe('jobsCommand', () => {
  const s1 = job({ id: 's1', kind: 'signoff', cwd: '/w', state: 'running', createdAt: 9_000_000 });
  const r1 = job({ id: 'r1', kind: 'run', cwd: '/w/other', state: 'queued', createdAt: 9_000_000 });
  const n1 = job({
    id: 'n1',
    kind: 'check',
    cwd: '/w/nested',
    state: 'running',
    createdAt: 9_000_000
  });
  const g1 = job({ id: 'g1', kind: 'run', cwd: '/gone', state: 'running', createdAt: 9_000_000 });
  const f1 = job({ id: 'f1', kind: 'signoff', cwd: '/w', state: 'passed', createdAt: 9_000_000 });
  const all = [s1, r1, n1, g1, f1];
  const listing = (list: JobRecord[]) =>
    stubApi({
      listJobs: (opts) => (opts?.active ? list.filter((j) => j.state !== 'passed') : list)
    });
  const ids = (text: string) =>
    text
      .trim()
      .split('\n')
      .map((l) => l.split('  ')[0]);

  it("typed in a subdirectory, lists the worktree's signoff and a run job from another subdirectory", async () => {
    const d = deps({ api: listing(all) });
    expect(await jobsCommand({}, null, d)).toBe(0);
    expect(ids(d.out())).toEqual(expect.arrayContaining(['s1', 'r1']));
  });

  it("leaves out a nested worktree's job and a job whose cwd has no root", async () => {
    const d = deps({ api: listing(all) });
    await jobsCommand({}, null, d);
    expect(ids(d.out())).toEqual(['s1', 'r1']);
  });

  it('asks listJobs for active jobs only', async () => {
    const calls: unknown[] = [];
    const d = deps({
      api: stubApi({
        listJobs: (opts) => {
          calls.push(opts);
          return [];
        }
      })
    });
    await jobsCommand({}, null, d);
    expect(calls).toEqual([{ active: true }]);
  });

  it('outside a checkout, matches by cwd', async () => {
    const out = job({ id: 'o1', kind: 'run', cwd: '/tmp/out', state: 'running' });
    const d = deps({ api: listing([...all, out]), cwd: () => '/tmp/out' });
    await jobsCommand({}, null, d);
    expect(ids(d.out())).toEqual(['o1']);
  });

  it('--all lists every job and calls root for nothing', async () => {
    const calls: unknown[] = [];
    const roots: string[] = [];
    let cwds = 0;
    const d = deps({
      api: stubApi({
        listJobs: (opts) => {
          calls.push(opts);
          return all;
        }
      }),
      root: (dir) => {
        roots.push(dir);
        return null;
      },
      cwd: () => {
        cwds++;
        return '/w/sub';
      }
    });
    await jobsCommand({ all: true }, null, d);
    expect(calls).toEqual([undefined]);
    expect(roots).toEqual([]);
    expect(cwds).toBe(0);
    expect(ids(d.out())).toEqual(['s1', 'r1', 'n1', 'g1', 'f1']);
  });

  it('writes id, kind, state, age and waitingFor', async () => {
    const j = job({
      id: 's1',
      state: 'running',
      cwd: '/w',
      createdAt: 10_000_000 - 125_000,
      waitingFor: 'memory is short'
    });
    const d = deps({ api: listing([j]) });
    await jobsCommand({}, null, d);
    expect(d.out()).toBe('s1  signoff  running  2m  memory is short\n');
  });

  it('writes the label of the last finished step when nothing is waited for', async () => {
    const j = job({
      id: 's1',
      state: 'running',
      cwd: '/w',
      createdAt: 10_000_000 - 125_000,
      steps: [step, { ...step, label: 'test' }]
    });
    const d = deps({ api: listing([j]) });
    await jobsCommand({}, null, d);
    expect(d.out()).toBe('s1  signoff  running  2m  test\n');
  });

  it('ends the line after the age when there is neither', async () => {
    const j = job({ id: 's1', state: 'running', cwd: '/w', createdAt: 10_000_000 - 125_000 });
    const d = deps({ api: listing([j]) });
    await jobsCommand({}, null, d);
    expect(d.out()).toBe('s1  signoff  running  2m\n');
  });

  it('writes the list as a JSON array with --json', async () => {
    const d = deps({ api: listing(all) });
    expect(await jobsCommand({ json: true }, null, d)).toBe(0);
    expect(JSON.parse(d.out())).toEqual([s1, r1]);
  });

  it('writes "no jobs" when there are none', async () => {
    const d = deps({ api: listing([]) });
    expect(await jobsCommand({}, null, d)).toBe(0);
    expect(d.out()).toBe('no jobs\n');
  });

  it('writes [] with --json when there are none', async () => {
    const d = deps({ api: listing([]) });
    expect(await jobsCommand({ json: true }, null, d)).toBe(0);
    expect(d.out()).toBe('[]\n');
  });
});

describe('default root', () => {
  it('gives null for a directory that does not exist', () => {
    expect(defaultJobCommandDeps().root('/no/such/dir')).toBeNull();
  });
});
