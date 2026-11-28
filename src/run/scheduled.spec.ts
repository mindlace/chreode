import { describe, expect, it } from 'vitest';
import type { PlannedStep } from '../signoff/plan.js';
import {
  RERUN_DRAIN_MS,
  SchedulerCancelled,
  SchedulerWaitTimeout
} from '../scheduler/contract/index.js';
import type {
  ScheduledRunDeps,
  StepAttempt,
  StepResult,
  TelemetryRecord
} from '../scheduler/contract/index.js';
import type { FlakeEvent } from '../flakes/log.js';
import { fakeSession, type FakeSessionOptions } from '../scheduler/contract/fakes.js';
import { runScheduledSteps, unitsFor } from './scheduled.js';

const step = (over: Partial<PlannedStep> = {}): PlannedStep => ({
  label: 'lint',
  command: 'npm run lint',
  policeStderr: false,
  timeoutMs: 1000,
  holds: [],
  ...over
});
const attempt = (over: Partial<StepAttempt> = {}): StepAttempt => ({
  outcome: 'passed',
  exitCode: 0,
  durationMs: 5,
  ...over
});
const T0 = 1_800_000_000_000;
const TELEMETRY = { CHREODE_GRANT: 'g', CHREODE_TELEMETRY: '/t/1' };

/** Every acquire, granted or rejected, takes 30 ms of the rig's clock. */
function rig(
  attempts: StepAttempt[],
  opts: FakeSessionOptions = {},
  over: Partial<ScheduledRunDeps> = {}
) {
  const clock = { t: T0 };
  const session = fakeSession(opts);
  const acquire = session.acquire.bind(session);
  session.acquire = async (...args) => {
    clock.t += 30;
    return acquire(...args);
  };
  const ran: { label: string; env: Record<string, string> }[] = [];
  const logs: string[] = [];
  const results: StepResult[] = [];
  const read: string[] = [];
  const deps: ScheduledRunDeps = {
    session,
    runStep: async (s, env, onSpawn) => {
      ran.push({ label: s.label, env });
      onSpawn(100 + ran.length);
      return attempts[ran.length - 1] ?? attempt();
    },
    readTelemetry: (path) => {
      read.push(path);
      return [];
    },
    appendFlake: null,
    sha: null,
    now: () => clock.t,
    log: (m) => void logs.push(m),
    onStep: (r) => void results.push(r),
    ...over
  };
  return { session, deps, ran, logs, results, read, clock };
}
const A = step({ label: 'a' });
const B = step({ label: 'b' });

describe('unitsFor', () => {
  it('makes one unit per step, in order', () => {
    expect(
      unitsFor(
        [step(), step({ label: 'e2e', command: 'npm run e2e', holds: ['port:4173'] })],
        'o/r',
        '/w'
      )
    ).toEqual([
      {
        key: { repo: 'o/r', label: 'lint', variant: '' },
        cwd: '/w',
        command: 'npm run lint',
        holds: []
      },
      {
        key: { repo: 'o/r', label: 'e2e', variant: '' },
        cwd: '/w',
        command: 'npm run e2e',
        holds: ['port:4173']
      }
    ]);
  });
});

describe('runScheduledSteps', () => {
  it('returns [] and acquires nothing for an empty step list', async () => {
    const r = rig([]);
    expect(await runScheduledSteps([], r.deps)).toEqual([]);
    expect(r.session.acquired).toEqual([]);
  });

  it('runs every passing step under its own grant and leaves the session open', async () => {
    const r = rig([attempt(), attempt({ outcome: 'allowed-stderr' })], { env: TELEMETRY });
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out).toEqual([
      { label: 'a', outcome: 'passed', exitCode: 0, durationMs: 5, waitMs: 30, rerun: null },
      { label: 'b', outcome: 'allowed-stderr', exitCode: 0, durationMs: 5, waitMs: 30, rerun: null }
    ]);
    expect(r.results).toEqual(out);
    expect(r.session.acquired.map((a) => a.unitIndex)).toEqual([0, 1]);
    expect(r.ran).toEqual([
      { label: 'a', env: TELEMETRY },
      { label: 'b', env: TELEMETRY }
    ]);
    expect(r.session.started).toEqual([
      { grantId: 'g1', rootPid: 101, pgid: 101 },
      { grantId: 'g2', rootPid: 102, pgid: 102 }
    ]);
    expect(r.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'passed', exitCode: 0, durationMs: 5 } },
      { grantId: 'g2', outcome: { state: 'passed', exitCode: 0, durationMs: 5 } }
    ]);
    expect(r.read).toEqual([]);
    expect(r.session.closed).toBe(false);
  });

  it('stops at the first step that does not pass', async () => {
    const r = rig([attempt({ outcome: 'failed', exitCode: 1 })]);
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out.map((s) => s.outcome)).toEqual(['failed']);
    expect(r.ran.map((x) => x.label)).toEqual(['a']);
    expect(r.results).toHaveLength(1);
  });

  it.each([
    { outcome: 'failed-stderr', exitCode: 0, state: 'failed', shown: 'failed' },
    { outcome: 'timed-out', exitCode: null, state: 'timed-out', shown: 'timed-out' },
    { outcome: 'interrupted', exitCode: null, state: 'interrupted', shown: 'interrupted' }
  ] as const)(
    'releases a $outcome attempt as $state and shows $shown',
    async ({ outcome, exitCode, state, shown }) => {
      const r = rig([attempt({ outcome, exitCode, durationMs: 9 })]);
      const out = await runScheduledSteps([A, B], r.deps);
      expect(r.session.released).toEqual([
        { grantId: 'g1', outcome: { state, exitCode, durationMs: 9 } }
      ]);
      expect(out.map((s) => s.outcome)).toEqual([shown]);
    }
  );

  it.each(['failed', 'timed-out'] as const)(
    'reads the telemetry of a %s attempt before it releases the grant',
    async (outcome) => {
      const releasedAtRead: number[] = [];
      const r = rig([attempt({ outcome, exitCode: 1 })], { env: TELEMETRY });
      r.deps.readTelemetry = (path) => {
        releasedAtRead.push(r.session.released.length);
        r.read.push(path);
        return [];
      };
      await runScheduledSteps([A], r.deps);
      expect(r.read).toEqual(['/t/1']);
      expect(releasedAtRead).toEqual([0]);
      expect(r.session.released).toHaveLength(1);
    }
  );

  it('reads nothing for a failure whose grant has no telemetry path', async () => {
    const r = rig([attempt({ outcome: 'failed', exitCode: 1 })], { mode: 'inherited', env: {} });
    const out = await runScheduledSteps([A], r.deps);
    expect(r.read).toEqual([]);
    expect(out[0]).toMatchObject({ outcome: 'failed', rerun: null });
    expect(r.session.acquired).toHaveLength(1);
  });

  it('turns a rejected first acquire into an interrupted step and stops', async () => {
    const r = rig([], { rejectAcquire: { at: 0, error: new Error('cancelled by test') } });
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out).toEqual([
      { label: 'a', outcome: 'interrupted', exitCode: null, durationMs: 0, waitMs: 30, rerun: null }
    ]);
    expect(r.logs).toEqual(['[chreode] cancelled by test']);
    expect(r.ran).toEqual([]);
    expect(r.results).toEqual(out);
    expect(r.session.released).toEqual([]);
  });

  it('releases a step that never reports a pid', async () => {
    const r = rig([]);
    r.deps.runStep = async () => attempt({ outcome: 'failed', exitCode: 1 });
    await runScheduledSteps([A], r.deps);
    expect(r.session.started).toEqual([]);
    expect(r.session.released.map((x) => x.outcome.state)).toEqual(['failed']);
  });

  it('releases the grant as failed and rethrows when runStep throws', async () => {
    const boom = new Error('boom');
    const r = rig([]);
    r.deps.runStep = async () => {
      r.clock.t += 7;
      throw boom;
    };
    await expect(runScheduledSteps([A, B], r.deps)).rejects.toBe(boom);
    expect(r.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 7 } }
    ]);
    expect(r.session.acquired).toHaveLength(1);
    expect(r.results).toEqual([]);
  });
});

describe('the rerun', () => {
  const FAILED = attempt({ outcome: 'failed', exitCode: 1, durationMs: 50 });
  const LINE_1 = '[chreode] a failed while other work was running; rerunning it alone';
  const LINE_2 = '[chreode] a passed alone: recorded as a flake';
  const LINE_3 = '[chreode] a could not be rerun alone within 10m; keeping its failure';
  const E1: FlakeEvent = {
    kind: 'unit',
    runner: 'vitest',
    project: '',
    file: 'src/x.spec.ts',
    title: 'x',
    firstAttemptError: 'boom',
    at: '2026-11-01T00:00:00.000Z'
  };
  const E2: FlakeEvent = {
    ...E1,
    kind: 'e2e',
    runner: 'playwright',
    file: 'e2e/y.spec.ts',
    sha: 'old'
  };
  const FILE_RECORD: TelemetryRecord = {
    type: 'file',
    runner: 'vitest',
    project: '',
    file: 'src/x.spec.ts',
    durationMs: 1,
    tests: 1,
    failed: 1,
    retried: 0
  };
  const flakes = (records: TelemetryRecord[], sha: string | null) => {
    const events: FlakeEvent[] = [];
    return {
      events,
      over: {
        readTelemetry: () => records,
        appendFlake: (e: FlakeEvent) => void events.push(e),
        sha
      }
    };
  };

  it('treats a co-run failure that passes alone as passed-on-rerun and goes on', async () => {
    const r = rig([FAILED, attempt({ durationMs: 20 })], { coRan: [true], env: TELEMETRY });
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out[0]).toEqual({
      label: 'a',
      outcome: 'passed-on-rerun',
      exitCode: 1,
      durationMs: 50,
      waitMs: 60,
      rerun: { passed: true, exitCode: 0, durationMs: 20 }
    });
    expect(out.map((s) => s.label)).toEqual(['a', 'b']);
    expect(r.session.acquired[1]).toEqual({
      unitIndex: 0,
      attempt: 2,
      exclusive: true,
      maxWaitMs: RERUN_DRAIN_MS
    });
    expect(r.session.started.map((s) => s.grantId)).toEqual(['g1', 'g2', 'g3']);
    expect(r.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: 1, durationMs: 50 } },
      { grantId: 'g2', outcome: { state: 'passed', exitCode: 0, durationMs: 20 } },
      { grantId: 'g3', outcome: { state: 'passed', exitCode: 0, durationMs: 5 } }
    ]);
    expect(r.logs).toEqual([LINE_1, LINE_2]);
    expect(r.results).toEqual(out);
    expect(r.read).toEqual(['/t/1']);
  });

  it('reruns a co-run timeout too', async () => {
    const r = rig([attempt({ outcome: 'timed-out', exitCode: null }), attempt()], {
      coRan: [true]
    });
    expect((await runScheduledSteps([A], r.deps))[0]).toMatchObject({
      outcome: 'passed-on-rerun',
      exitCode: null
    });
  });

  it('gives a failing rerun outcome to the step and stops the run', async () => {
    const flake = flakes([{ type: 'failure', event: E1 }], 'h');
    const r = rig(
      [FAILED, attempt({ outcome: 'timed-out', exitCode: null, durationMs: 70 })],
      { coRan: [true], env: TELEMETRY },
      flake.over
    );
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out).toEqual([
      {
        label: 'a',
        outcome: 'timed-out',
        exitCode: 1,
        durationMs: 50,
        waitMs: 60,
        rerun: { passed: false, exitCode: null, durationMs: 70 }
      }
    ]);
    expect(r.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: 1, durationMs: 50 } },
      { grantId: 'g2', outcome: { state: 'timed-out', exitCode: null, durationMs: 70 } }
    ]);
    expect(r.logs).toEqual([LINE_1]);
    expect(flake.events).toEqual([]);
  });

  it('fails the step when the rerun exits 0 with unexpected stderr', async () => {
    const flake = flakes([], 'h');
    const r = rig([FAILED, attempt({ outcome: 'failed-stderr' })], { coRan: [true] }, flake.over);
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ outcome: 'failed', rerun: { passed: false, exitCode: 0 } });
    expect(flake.events).toEqual([]);
  });

  it.each([
    [new SchedulerWaitTimeout('drain'), LINE_3],
    [new SchedulerCancelled('cancelled'), '[chreode] cancelled']
  ])('keeps the first failure when the rerun acquire rejects with %s', async (error, line) => {
    const r = rig([FAILED], { coRan: [true], rejectAcquire: { at: 1, error } });
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out).toEqual([
      { label: 'a', outcome: 'failed', exitCode: 1, durationMs: 50, waitMs: 60, rerun: null }
    ]);
    expect(r.logs).toEqual([LINE_1, line]);
    expect(r.ran).toHaveLength(1);
    expect(r.results).toEqual(out);
  });

  it('ends allowed-stderr when the rerun does, with its rerun passed and the flake recorded', async () => {
    const flake = flakes([], 'h');
    const r = rig(
      [FAILED, attempt({ outcome: 'allowed-stderr', durationMs: 20 })],
      { coRan: [true] },
      flake.over
    );
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out[0]).toEqual({
      label: 'a',
      outcome: 'allowed-stderr',
      exitCode: 1,
      durationMs: 50,
      waitMs: 60,
      rerun: { passed: true, exitCode: 0, durationMs: 20 }
    });
    expect(out.map((s) => s.label)).toEqual(['a', 'b']);
    expect(r.logs).toEqual([LINE_1, LINE_2]);
    expect(flake.events).toHaveLength(1);
    expect(r.session.released.map((x) => x.outcome.state)).toEqual(['failed', 'passed', 'passed']);
  });

  it('releases the second grant as failed and rethrows when its runStep throws', async () => {
    const boom = new Error('boom');
    const flake = flakes([], 'h');
    const r = rig([], { coRan: [true] }, flake.over);
    let calls = 0;
    r.deps.runStep = async () => {
      if (calls++ === 0) return FAILED;
      r.clock.t += 7;
      throw boom;
    };
    await expect(runScheduledSteps([A, B], r.deps)).rejects.toBe(boom);
    expect(r.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: 1, durationMs: 50 } },
      { grantId: 'g2', outcome: { state: 'failed', exitCode: null, durationMs: 7 } }
    ]);
    expect(r.results).toEqual([]);
    expect(flake.events).toEqual([]);
  });

  it.each([
    [attempt({ outcome: 'failed', exitCode: 1 }), [false]],
    [attempt({ outcome: 'failed-stderr' }), [true]],
    [attempt({ outcome: 'interrupted', exitCode: null }), [true]]
  ])('does not rerun %j when coRan is %j', async (first, coRan) => {
    const r = rig([first], { coRan });
    const out = await runScheduledSteps([A], r.deps);
    expect(r.session.acquired).toHaveLength(1);
    expect(out[0].rerun).toBeNull();
    expect(r.logs).toEqual([]);
  });

  it("builds flake events from the first attempt's failure records, with the run's sha", async () => {
    const flake = flakes(
      [FILE_RECORD, { type: 'failure', event: E1 }, { type: 'failure', event: E2 }],
      'h'
    );
    const r = rig([FAILED, attempt()], { coRan: [true], env: TELEMETRY }, flake.over);
    await runScheduledSteps([A], r.deps);
    expect(flake.events).toEqual([
      { ...E1, sha: 'h' },
      { ...E2, sha: 'h' }
    ]);
  });

  it('passes the events on as the reporters wrote them when the sha is null', async () => {
    const flake = flakes(
      [
        { type: 'failure', event: E1 },
        { type: 'failure', event: E2 }
      ],
      null
    );
    const r = rig([FAILED, attempt()], { coRan: [true], env: TELEMETRY }, flake.over);
    await runScheduledSteps([A], r.deps);
    expect(flake.events).toEqual([E1, E2]);
  });

  it('records one step-level event when there is no failure record', async () => {
    const flake = flakes([FILE_RECORD], 'h');
    const r = rig([FAILED, attempt()], { coRan: [true], env: TELEMETRY }, flake.over);
    await runScheduledSteps([A], r.deps);
    expect(flake.events).toEqual([
      {
        kind: 'load',
        runner: 'step',
        project: '',
        file: 'a',
        title: 'failed under load, passed alone',
        firstAttemptError: 'exit code 1',
        sha: 'h',
        at: new Date(T0 + 60).toISOString()
      }
    ]);
  });

  it('records the step-level event of a timeout, with no sha key when the sha is null', async () => {
    const flake = flakes([], null);
    const r = rig(
      [attempt({ outcome: 'timed-out', exitCode: null }), attempt()],
      { coRan: [true] },
      flake.over
    );
    await runScheduledSteps([A], r.deps);
    expect(flake.events).toHaveLength(1);
    expect(flake.events[0]).toMatchObject({ runner: 'step', firstAttemptError: 'timed out' });
    expect('sha' in flake.events[0]).toBe(false);
  });

  it('passes on rerun with a null appendFlake', async () => {
    const r = rig([FAILED, attempt()], { coRan: [true] });
    expect((await runScheduledSteps([A], r.deps))[0].outcome).toBe('passed-on-rerun');
  });
});
