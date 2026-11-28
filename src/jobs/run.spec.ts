import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InlineMain, StepResult } from '../scheduler/contract/index.js';
import { QUEUED_LIMIT_MS, readStored } from './store.js';
import { harness, record } from './testing.js';
import { runJob, runnerArgs } from './run.js';

const ID = 'aaaaaaaa';

function step(label: string): StepResult {
  return { label, outcome: 'passed', exitCode: 0, durationMs: 5, waitMs: 1, rerun: null };
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe('runnerArgs', () => {
  it('appends --no-detach for signoff and check', () => {
    expect(runnerArgs(record({ kind: 'check', argv: ['--base', 'main'] }))).toEqual([
      'node',
      'chreode',
      'check',
      '--base',
      'main',
      '--no-detach'
    ]);
    expect(runnerArgs(record({ kind: 'signoff', argv: [] }))).toEqual([
      'node',
      'chreode',
      'signoff',
      '--no-detach'
    ]);
  });
  it('puts --no-detach before the -- of a run job', () => {
    expect(
      runnerArgs(record({ kind: 'run', argv: ['--label', 'x', '--', 'npm', 'test', '--', '-t'] }))
    ).toEqual([
      'node',
      'chreode',
      'run',
      '--label',
      'x',
      '--no-detach',
      '--',
      'npm',
      'test',
      '--',
      '-t'
    ]);
  });
  it('keeps every argument of a run job with no --', () => {
    expect(runnerArgs(record({ kind: 'run', argv: ['--label', 'x'] }))).toEqual([
      'node',
      'chreode',
      'run',
      '--label',
      'x',
      '--no-detach'
    ]);
  });
});

describe('runJob', () => {
  it('returns 1 and prints an error when the record is missing', async () => {
    const h = harness();
    const main = vi.fn<InlineMain>(async () => 0);
    expect(await runJob(h.deps, ID, main)).toBe(1);
    expect(main).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[chreode] job aaaaaaaa not found');
    expect(h.sigterm.listeners()).toBe(0);
  });

  it('writes running, startedAt and its own pid before calling main', async () => {
    const h = harness();
    h.put({ id: ID });
    let seen: unknown;
    await runJob(h.deps, ID, async () => {
      seen = readStored(h.deps, ID);
      return 0;
    });
    expect(seen).toMatchObject({ state: 'running', startedAt: 1_000_000, runnerPid: process.pid });
  });

  it('calls main with the job arguments, the process environment and a context', async () => {
    const h = harness();
    const job = h.put({ id: ID, kind: 'check', argv: ['--base', 'main'] });
    const main = vi.fn<InlineMain>(async () => 0);
    await runJob(h.deps, ID, main);
    expect(main).toHaveBeenCalledTimes(1);
    const [argv, env, ctx] = main.mock.calls[0];
    expect(argv).toEqual(runnerArgs(job));
    expect(env).toBe(process.env);
    expect(ctx.signal.aborted).toBe(false);
    expect(typeof ctx.onWait).toBe('function');
    expect(typeof ctx.onStep).toBe('function');
  });

  it('finishes as passed for code 0', async () => {
    const h = harness();
    h.put({ id: ID });
    const code = await runJob(h.deps, ID, async () => {
      h.clock.t += 500;
      return 0;
    });
    expect(code).toBe(0);
    expect(readStored(h.deps, ID)).toMatchObject({
      state: 'passed',
      exitCode: 0,
      finishedAt: h.clock.t,
      waitingFor: null
    });
    expect(h.clock.t).toBe(1_000_500);
  });

  it('finishes as failed with the code main returned', async () => {
    const h = harness();
    h.put({ id: ID });
    const code = await runJob(h.deps, ID, async () => 3);
    expect(code).toBe(3);
    expect(readStored(h.deps, ID)).toMatchObject({ state: 'failed', exitCode: 3 });
  });

  it('finishes as failed with exit code 1 and prints when main rejects', async () => {
    const h = harness();
    h.put({ id: ID });
    const code = await runJob(h.deps, ID, async () => {
      throw new Error('boom');
    });
    expect(code).toBe(1);
    expect(readStored(h.deps, ID)).toMatchObject({
      state: 'failed',
      exitCode: 1,
      waitingFor: null
    });
    expect(errorSpy).toHaveBeenCalledWith('[chreode] boom');
  });

  it('prints a rejecting main message that has no prefix with one prefix', async () => {
    const h = harness();
    h.put({ id: ID });
    await runJob(h.deps, ID, async () => {
      throw new Error('plain');
    });
    await runJob(h.deps, ID, async () => {
      throw new Error('[chreode] already prefixed');
    });
    expect(errorSpy.mock.calls).toEqual([['[chreode] plain'], ['[chreode] already prefixed']]);
  });

  it('writes runner.start before its first write of job.json', async () => {
    const h = harness();
    h.put({ id: ID });
    h.starts.set(process.pid, 1_234_567);
    await runJob(h.deps, ID, async () => 0);
    expect(h.startCalls[0]).toBe(process.pid);
    expect(h.mem.files.get(`/s/jobs/${ID}/runner.start`)?.toString()).toBe('1234567');
    const log = h.mem.log;
    const start = log.indexOf(`write /s/jobs/${ID}/runner.start`);
    const first = log.findIndex((l) => l.endsWith(`/s/jobs/${ID}/job.json.tmp`));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(first);
    expect(log.filter((l) => l.endsWith('runner.start'))).toHaveLength(1);
  });

  it('writes no runner.start when startOf gives null or throws', async () => {
    const h = harness();
    h.put({ id: ID });
    await runJob(h.deps, ID, async () => 0);
    expect(h.mem.files.has(`/s/jobs/${ID}/runner.start`)).toBe(false);
    h.deps.startOf = () => {
      throw new Error('ps failed');
    };
    expect(await runJob(h.deps, ID, async () => 0)).toBe(0);
    expect(h.mem.files.has(`/s/jobs/${ID}/runner.start`)).toBe(false);
  });

  it('still runs the job when runner.start cannot be written', async () => {
    const h = harness();
    h.put({ id: ID });
    h.starts.set(process.pid, 1_234_567);
    h.mem.failNext('writeFileSync', 'runner.start', new Error('EROFS'));
    const main = vi.fn<InlineMain>(async () => 0);
    expect(await runJob(h.deps, ID, main)).toBe(0);
    expect(main).toHaveBeenCalledTimes(1);
    expect(readStored(h.deps, ID)).toMatchObject({ state: 'passed' });
    expect(h.mem.files.has(`/s/jobs/${ID}/runner.start`)).toBe(false);
  });

  it('writes each onWait text to waitingFor, and null clears it', async () => {
    const h = harness();
    h.put({ id: ID });
    const seen: (string | null | undefined)[] = [];
    await runJob(h.deps, ID, async (_a, _e, ctx) => {
      ctx.onWait('waiting for build');
      seen.push(readStored(h.deps, ID)?.waitingFor);
      ctx.onWait('waiting for test');
      seen.push(readStored(h.deps, ID)?.waitingFor);
      ctx.onWait(null);
      seen.push(readStored(h.deps, ID)?.waitingFor);
      return 0;
    });
    expect(seen).toEqual(['waiting for build', 'waiting for test', null]);
  });

  it('appends each onStep result to steps, in order', async () => {
    const h = harness();
    h.put({ id: ID });
    let mid: StepResult[] | undefined;
    await runJob(h.deps, ID, async (_a, _e, ctx) => {
      ctx.onStep(step('one'));
      mid = readStored(h.deps, ID)?.steps;
      ctx.onStep(step('two'));
      return 0;
    });
    expect(mid?.map((s) => s.label)).toEqual(['one']);
    expect(readStored(h.deps, ID)?.steps).toEqual([step('one'), step('two')]);
  });

  it('clears waitingFor when it finishes', async () => {
    const h = harness();
    h.put({ id: ID });
    await runJob(h.deps, ID, async (_a, _e, ctx) => {
      ctx.onWait('waiting for build');
      return 0;
    });
    expect(readStored(h.deps, ID)?.waitingFor).toBeNull();
  });

  it('changes nothing when onWait and onStep are called after the final write', async () => {
    const h = harness();
    h.put({ id: ID });
    let late: (() => void) | undefined;
    await runJob(h.deps, ID, async (_a, _e, ctx) => {
      late = () => {
        ctx.onWait('late');
        ctx.onStep(step('late'));
      };
      return 0;
    });
    const before = readStored(h.deps, ID);
    const writes = h.mem.log.length;
    late?.();
    expect(h.mem.log.length).toBe(writes);
    expect(readStored(h.deps, ID)).toEqual(before);
  });

  it('writes every record through job.json.tmp and a rename', async () => {
    const h = harness();
    h.put({ id: ID });
    await runJob(h.deps, ID, async (_a, _e, ctx) => {
      ctx.onWait('x');
      ctx.onStep(step('one'));
      return 0;
    });
    expect(h.mem.log).not.toContain('write /s/jobs/aaaaaaaa/job.json');
    expect(h.mem.log).toContain('write /s/jobs/aaaaaaaa/job.json.tmp');
    expect(h.mem.log).toContain('rename /s/jobs/aaaaaaaa/job.json.tmp /s/jobs/aaaaaaaa/job.json');
    const writes = h.mem.log.filter((l) => l.startsWith('write '));
    const renames = h.mem.log.filter((l) => l.startsWith('rename '));
    expect(writes).toHaveLength(renames.length);
    expect(writes.length).toBeGreaterThanOrEqual(4);
  });

  it('removes its SIGTERM listener when it returns', async () => {
    const h = harness();
    h.put({ id: ID });
    let inside = -1;
    await runJob(h.deps, ID, async () => {
      inside = h.sigterm.listeners();
      return 0;
    });
    expect(inside).toBe(1);
    expect(h.sigterm.listeners()).toBe(0);
  });

  it('removes its SIGTERM listener when main rejects', async () => {
    const h = harness();
    h.put({ id: ID });
    await runJob(h.deps, ID, async () => {
      throw new Error('boom');
    });
    expect(h.sigterm.listeners()).toBe(0);
  });
});

describe('runJob cancelled', () => {
  it('aborts the signal, and a main that was waiting on it ends the job as cancelled with 130', async () => {
    const h = harness();
    h.put({ id: ID });
    const main: InlineMain = (_a, _e, ctx) =>
      new Promise((_, reject) =>
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')))
      );
    const done = runJob(h.deps, ID, main);
    await Promise.resolve();
    h.sigterm.fire();
    expect(await done).toBe(130);
    expect(readStored(h.deps, ID)).toMatchObject({
      state: 'cancelled',
      exitCode: 130,
      waitingFor: null
    });
    expect(errorSpy).toHaveBeenCalledWith('[chreode] aborted');
    expect(h.sigterm.listeners()).toBe(0);
  });

  it('ends as cancelled with 130 when a running main returns non-zero after SIGTERM', async () => {
    const h = harness();
    h.put({ id: ID });
    const code = await runJob(h.deps, ID, async (_a, _e, ctx) => {
      h.sigterm.fire();
      expect(ctx.signal.aborted).toBe(true);
      return 143;
    });
    expect(code).toBe(130);
    expect(readStored(h.deps, ID)).toMatchObject({ state: 'cancelled', exitCode: 130 });
  });

  it('ends as passed when main returns 0 after SIGTERM', async () => {
    const h = harness();
    h.put({ id: ID });
    const code = await runJob(h.deps, ID, async () => {
      h.sigterm.fire();
      return 0;
    });
    expect(code).toBe(0);
    expect(readStored(h.deps, ID)).toMatchObject({ state: 'passed', exitCode: 0 });
  });
});

describe("runJob for a record that is not the directory's", () => {
  it.each(['../..', 'bbbbbbbb'])('returns 1 without calling main when the id is %j', async (id) => {
    const h = harness();
    h.mem.dirs.add('/s/jobs/aaaaaaaa');
    h.mem.files.set('/s/jobs/aaaaaaaa/job.json', Buffer.from(JSON.stringify(record({ id }))));
    const main = vi.fn<InlineMain>(async () => 0);
    expect(await runJob(h.deps, ID, main)).toBe(1);
    expect(main).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[chreode] job aaaaaaaa not found');
    expect(h.mem.log).toEqual([]);
  });
});

describe('runJob that starts late', () => {
  it('gives the job up when now is just past QUEUED_LIMIT_MS after createdAt', async () => {
    const h = harness();
    h.put({ id: ID, createdAt: 1_000_000 });
    h.mem.log.length = 0;
    h.clock.t = 1_000_000 + QUEUED_LIMIT_MS + 1;
    h.starts.set(process.pid, 5);
    const main = vi.fn<InlineMain>(async () => 0);
    expect(await runJob(h.deps, ID, main)).toBe(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '[chreode] job aaaaaaaa waited too long for its runner and was given up as lost; not running it'
    );
    expect(main).not.toHaveBeenCalled();
    expect(h.mem.log).toEqual([]);
    expect(h.startCalls).toEqual([]);
    expect(readStored(h.deps, ID)?.state).toBe('queued');
    expect(h.sigterm.listeners()).toBe(0);
  });

  it('runs the job when now is exactly QUEUED_LIMIT_MS after createdAt', async () => {
    const h = harness();
    h.put({ id: ID, createdAt: 1_000_000 });
    h.clock.t = 1_000_000 + QUEUED_LIMIT_MS;
    const main = vi.fn<InlineMain>(async () => 0);
    expect(await runJob(h.deps, ID, main)).toBe(0);
    expect(main).toHaveBeenCalledTimes(1);
    expect(readStored(h.deps, ID)?.state).toBe('passed');
  });
});
