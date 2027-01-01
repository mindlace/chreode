import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InlineMain, JobRecord, RunContext } from '../scheduler/contract/index.js';
import { runJob } from './run.js';
import { readStored } from './store.js';
import { submitJob } from './submit.js';
import { harness, sink, type Harness } from './testing.js';
import { watchJob } from './watch.js';

const ID = 'aaaaaaaa';
const WATCHED = `/s/jobs/${ID}/watched`;
const TESTED = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

/** A harness whose kill of this process reaches the runner's own SIGTERM listeners. */
function runner(over: Partial<JobRecord> = {}) {
  const h = harness();
  h.put({ id: ID, ...over });
  h.deps.kill = (pid, signal) => {
    h.killed.push({ pid, signal });
    if (pid === process.pid) h.sigterm.fire();
  };
  return h;
}

const touch = (h: Harness, at = h.clock.t) => h.mem.files.set(WATCHED, Buffer.from(String(at)));

const fire = (h: Harness, times: number) => {
  for (let i = 0; i < times; i++) h.timers.fire();
};

/** Runs the job with `act` as its work and returns the record it left and what it printed. */
async function run(h: Harness, act: (ctx: RunContext) => void | Promise<void>) {
  const main: InlineMain = async (_argv, _env, ctx) => {
    await act(ctx);
    return ctx.signal.aborted ? 1 : 0;
  };
  await runJob(h.deps, ID, main);
  return { state: readStored(h.deps, ID)?.state, printed: errorSpy.mock.calls.flat() };
}

describe('a watcher', () => {
  it('touches the job at once and then once a second', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    await watchJob(h.deps, ID, { waitMs: 2_500, out: sink() });
    expect(h.mem.log).toEqual(Array(3).fill(`write ${WATCHED}`));
    expect(h.mem.files.get(WATCHED)?.toString()).toBe('1002000');
  });

  it('leaves a finished job alone', async () => {
    const h = harness();
    h.put({ id: ID, state: 'passed', exitCode: 0 });
    await watchJob(h.deps, ID, { waitMs: null, out: sink() });
    expect(h.mem.log).toEqual([]);
  });

  it('keeps watching when the touch fails', async () => {
    const h = harness();
    h.alive.add(7);
    h.put({ id: ID, state: 'running', runnerPid: 7 });
    h.mem.failNext('writeFileSync', 'watched', new Error('EROFS'));
    const job = await watchJob(h.deps, ID, { waitMs: 0, out: sink() });
    expect(job.state).toBe('running');
  });
});

describe('ctx.cancel', () => {
  it('says why once, aborts at once, and signals this process as chreode cancel does', async () => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.cancel('a reason');
      expect(ctx.signal.aborted).toBe(true);
      ctx.cancel('another');
    });
    expect(got).toEqual({ state: 'cancelled', printed: ['[chreode] cancelled: a reason'] });
    expect(h.killed).toEqual([{ pid: process.pid, signal: 'SIGTERM' }]);
  });

  it('does nothing once the job has ended, and the polling ends with it', async () => {
    const h = runner();
    let late: RunContext | undefined;
    await run(h, (ctx) => {
      expect(h.timers.count()).toBe(1);
      late = ctx;
    });
    late?.cancel('late');
    expect(h.timers.count()).toBe(0);
    expect(h.killed).toEqual([]);
    expect(readStored(h.deps, ID)?.state).toBe('passed');
  });
});

describe('a signoff whose commit is under test', () => {
  it('is cancelled when HEAD moves, watched or not', async () => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      h.git.head = `${MERGED}\n`;
      touch(h);
      fire(h, 1);
    });
    expect(got).toEqual({
      state: 'cancelled',
      printed: ['[chreode] cancelled: HEAD moved to bbbbbbb']
    });
  });

  it('is not cancelled by its own merge, nor by a HEAD that moves after the testing', async () => {
    const h = runner({ head: TESTED });
    const got = await run(h, (ctx) => {
      h.git.head = MERGED;
      fire(h, 3);
      ctx.testing(MERGED);
      fire(h, 3);
      ctx.testing(null);
      h.git.head = TESTED;
      fire(h, 3);
    });
    expect(got).toEqual({ state: 'passed', printed: [] });
  });

  it('is cancelled when nobody is watching and files have changed in two polls in a row', async () => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      touch(h, h.clock.t - 10_000);
      h.git.status = ' M src/x.ts\n';
      fire(h, 3);
      expect(ctx.signal.aborted).toBe(false);
      fire(h, 1);
    });
    expect(got).toEqual({
      state: 'cancelled',
      printed: ['[chreode] cancelled: nobody is watching and files have changed']
    });
  });

  it('carries on when the changed files are clean again at the next poll', async () => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      touch(h, 0);
      for (const status of ['', '', ' M x\n', '', ' M x\n', '']) {
        h.git.status = status;
        fire(h, 1);
      }
    });
    expect(got.state).toBe('passed');
  });

  it('carries on when files change under a watcher', async () => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      h.git.status = ' M src/x.ts\n';
      for (let i = 0; i < 10; i++) {
        touch(h);
        fire(h, 1);
      }
    });
    expect(got.state).toBe('passed');
  });

  it('carries on unwatched while the code is unchanged', async () => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      touch(h, 0);
      fire(h, 300);
    });
    expect(got.state).toBe('passed');
  });

  it('counts as watched after a sleep when its watcher touches within three polls', async () => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      h.git.status = ' M src/x.ts\n';
      touch(h);
      h.clock.t += 8 * 60 * 60_000;
      fire(h, 2);
      touch(h);
      fire(h, 4);
    });
    expect(got.state).toBe('passed');
  });

  it.each(['missing', ''])('takes a watched file that is %j for no sign at all', async (text) => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      if (text !== 'missing') h.mem.files.set(WATCHED, Buffer.from(text));
      h.git.status = ' M src/x.ts\n';
      fire(h, 10);
    });
    expect(got.state).toBe('passed');
  });

  it.each([
    ['rev-parse fails', { head: new Error('fatal'), status: ' M x\n' }],
    ['rev-parse gives no commit', { head: '\n', status: ' M x\n' }],
    ['status fails', { head: TESTED, status: new Error('fatal') }]
  ])('carries on when %s', async (_name, answers) => {
    const h = runner();
    const got = await run(h, (ctx) => {
      ctx.testing(TESTED);
      touch(h, 0);
      Object.assign(h.git, answers);
      fire(h, 10);
    });
    expect(got.state).toBe('passed');
  });

  it("asks for tracked files only, in the job's worktree, without taking the index lock", async () => {
    const h = runner({ cwd: '/w' });
    await run(h, (ctx) => {
      ctx.testing(TESTED);
      touch(h, 0);
      fire(h, 3);
    });
    expect(h.git.calls.slice(-2)).toEqual([
      '/w: rev-parse HEAD',
      '/w: --no-optional-locks status --porcelain --untracked-files=no'
    ]);
  });
});

describe('a run job', () => {
  const FIVE_MIN = 5 * 60_000;

  it('is cancelled while it waits, unwatched for five minutes', async () => {
    const h = runner({ kind: 'run', head: null });
    const got = await run(h, (ctx) => {
      ctx.onWait('waiting for memory');
      touch(h);
      fire(h, FIVE_MIN / 2_000 - 1);
      expect(ctx.signal.aborted).toBe(false);
      fire(h, 1);
    });
    expect(got).toEqual({
      state: 'cancelled',
      printed: ['[chreode] cancelled: nobody is waiting for it']
    });
  });

  it('is never cancelled once it has its grant', async () => {
    const h = runner({ kind: 'run', head: null });
    const got = await run(h, (ctx) => {
      ctx.onWait('waiting for memory');
      touch(h, 0);
      fire(h, 2);
      ctx.onWait(null);
      fire(h, 300);
    });
    expect(got.state).toBe('passed');
    expect(h.git.calls).toEqual([]);
  });

  it('waits on when a watcher comes back after a long sleep', async () => {
    const h = runner({ kind: 'run', head: null });
    const got = await run(h, (ctx) => {
      ctx.onWait('waiting for memory');
      touch(h);
      h.clock.t += 2 * FIVE_MIN;
      fire(h, 2);
      touch(h);
      fire(h, 5);
    });
    expect(got.state).toBe('passed');
  });
});

it('the same request joins a signoff that merged main, while it tests and while it pushes', async () => {
  const h = runner({ head: TESTED });
  const again = () =>
    submitJob(h.deps, { kind: 'signoff', cwd: '/repo', argv: [], head: MERGED, env: {} });
  h.alive.add(process.pid);
  const joined: boolean[] = [];
  const got = await run(h, async (ctx) => {
    ctx.testing(MERGED);
    joined.push((await again()).joined);
    ctx.testing(null);
    joined.push((await again()).joined);
  });
  expect(joined).toEqual([true, true]);
  expect(got).toEqual({ state: 'passed', printed: [] });
});
