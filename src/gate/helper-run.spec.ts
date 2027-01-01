import { beforeEach, describe, expect, it } from 'vitest';
import { describeWait } from '../scheduler/contract/wait.js';
import { variantOf } from '../scheduler/contract/units.js';
import {
  fakeScheduler,
  flush,
  manualClock,
  testDeps,
  WELCOME,
  type FakeScheduler,
  type ManualClock,
  type TestDeps
} from '../scheduler/client/fake-scheduler.js';
import { runHelper, type HelperDeps } from './helper-run.js';
import type { GateRequest } from './protocol.js';

const request: GateRequest = {
  label: 'unit',
  holds: ['db'],
  holderPid: 321,
  cwd: '/repo',
  argv: ['run', 'a.spec.ts']
};

const grant = {
  type: 'grant',
  grantId: 'g1',
  requestId: 'r1',
  unitIndex: 0,
  attempt: 1,
  telemetryPath: '/tmp/s/telemetry/g1.jsonl'
} as const;

describe('runHelper', () => {
  let sched: FakeScheduler;
  let clock: ManualClock;
  let out: string[];
  let err: string[];
  let asked: string[];
  let deps: HelperDeps & Pick<TestDeps, 'logs'>;
  beforeEach(() => {
    sched = fakeScheduler();
    clock = manualClock();
    out = [];
    err = [];
    asked = [];
    deps = {
      ...testDeps(sched, clock),
      repoIdIn: (cwd) => {
        asked.push(cwd);
        return 'me/repo';
      },
      out: (line) => out.push(line),
      err: (line) => err.push(line)
    };
  });

  it('enqueues one direct unit and wants it for the holder', async () => {
    void runHelper(request, deps);
    await flush();
    expect(sched.last().received.slice(1)).toEqual([
      {
        type: 'enqueue',
        request: {
          requestId: 'r1',
          origin: 'direct',
          jobId: null,
          worktree: '/repo',
          units: [
            {
              key: { repo: 'me/repo', label: 'unit', variant: variantOf(['run', 'a.spec.ts']) },
              cwd: '/repo',
              command: 'run a.spec.ts',
              holds: ['db']
            }
          ]
        }
      },
      { type: 'want', requestId: 'r1', unitIndex: 0, attempt: 1, exclusive: false, holderPid: 321 }
    ]);
  });

  it("asks for the repo id in the request's directory", async () => {
    void runHelper(request, deps);
    await flush();
    expect(asked).toEqual(['/repo']);
  });

  it('leaves jobId null even when CHREODE_JOB is set', async () => {
    deps = { ...deps, env: { ...deps.env, CHREODE_JOB: 'job-7' } };
    void runHelper(request, deps);
    await flush();
    expect(sched.last().received[1]).toMatchObject({
      type: 'enqueue',
      request: { jobId: null }
    });
  });

  it('prints the grant as one JSON line and exits granted, sending nothing more', async () => {
    const running = runHelper(request, deps);
    await flush();
    sched.last().send(grant);
    expect(await running).toBe(0);
    expect(out).toEqual(['{"grantId":"g1","telemetryPath":"/tmp/s/telemetry/g1.jsonl"}']);
    expect(sched.last().received.map((m) => m.type)).toEqual(['hello', 'enqueue', 'want']);
    expect(sched.last().closedByClient).toBe(true);
  });

  it('prints the cores when the grant has them', async () => {
    const running = runHelper(request, deps);
    await flush();
    sched.last().send({ ...grant, cores: 5 });
    expect(await running).toBe(0);
    expect(out).toEqual(['{"grantId":"g1","telemetryPath":"/tmp/s/telemetry/g1.jsonl","cores":5}']);
  });

  it('writes each new wait sentence to stderr', async () => {
    const running = runHelper(request, deps);
    await flush();
    const queued = {
      type: 'queued',
      requestId: 'r1',
      ahead: 1,
      reason: { kind: 'ahead', units: 1 }
    } as const;
    sched.last().send(queued);
    sched.last().send(queued);
    sched.last().send(grant);
    await running;
    expect(err).toEqual([`[chreode] unit: ${describeWait({ kind: 'ahead', units: 1 })}`]);
  });

  it('exits unavailable and prints nothing when the scheduler cannot be started', async () => {
    sched.listening = false;
    const running = runHelper(request, deps);
    await flush();
    await clock.advance(10_000);
    expect(await running).toBe(2);
    expect([out, err]).toEqual([[], []]);
  });

  it('exits unavailable when the connection closes before the grant', async () => {
    const running = runHelper(request, deps);
    await flush();
    sched.last().drop();
    expect(await running).toBe(2);
    expect(out).toEqual([]);
  });

  it('exits unavailable on an error message', async () => {
    const running = runHelper(request, deps);
    await flush();
    sched.last().send({ type: 'error', code: 'protocol', message: 'no' });
    expect(await running).toBe(2);
    expect(out).toEqual([]);
    expect(sched.last().closedByClient).toBe(true);
  });

  it('cancels and exits timedOut after an hour without a grant', async () => {
    const running = runHelper(request, deps);
    await flush();
    await clock.advance(3_600_000);
    expect(await running).toBe(3);
    expect(sched.last().received.at(-1)).toEqual({ type: 'cancel', requestId: 'r1' });
    expect(out).toEqual([]);
  });

  it('writes the retiring line to stderr once, and nothing to stdout until the grant', async () => {
    let hellos = 0;
    sched.respond = (message, conn) => {
      if (message.type !== 'hello') return;
      hellos++;
      conn.send(hellos <= 2 ? { type: 'retiring' } : WELCOME);
    };
    const running = runHelper(request, deps);
    await flush();
    await clock.advance(4_000);
    expect(hellos).toBe(3);
    expect(err).toEqual(['[chreode] waiting for an older scheduler to finish its work']);
    expect(out).toEqual([]);
    expect(deps.logs).toEqual([]);
    sched.last().send(grant);
    expect(await running).toBe(0);
    expect(out).toEqual(['{"grantId":"g1","telemetryPath":"/tmp/s/telemetry/g1.jsonl"}']);
    expect(err).toEqual(['[chreode] waiting for an older scheduler to finish its work']);
  });

  it('exits timedOut when the scheduler is still retiring after an hour', async () => {
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send({ type: 'retiring' });
    };
    const running = runHelper(request, deps);
    await flush();
    await clock.advance(3_600_000);
    expect(await running).toBe(3);
    expect([out, err]).toEqual([
      [],
      ['[chreode] waiting for an older scheduler to finish its work']
    ]);
  });
});
