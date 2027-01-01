import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PlannedStep } from '../signoff/plan.js';
import { SchedulerCancelled, SchedulerWaitTimeout } from '../scheduler/contract/index.js';
import type {
  ScheduledRunDeps,
  SessionMode,
  StepAttempt,
  StepResult,
  TelemetryRecord
} from '../scheduler/contract/index.js';
import type { FlakeEvent } from '../flakes/log.js';
import { fakeSession, type FakeSessionOptions } from '../scheduler/contract/fakes.js';
import { failureLine, runScheduledSteps, stepRunner, unitsFor } from './scheduled.js';

const step = (over: Partial<PlannedStep> = {}): PlannedStep => ({
  label: 'lint',
  command: 'npm run lint',
  policeStderr: false,
  timeoutMs: 1000,
  rerun: true,
  after: [],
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

/** A run with no scheduler, so one step at a time, its sessions all the one fake. Every acquire,
 *  granted or rejected, takes 30 ms of the rig's clock. */
function rig(
  attempts: StepAttempt[],
  opts: FakeSessionOptions = {},
  over: Partial<ScheduledRunDeps> = {}
) {
  const clock = { t: T0 };
  const session = fakeSession({ mode: 'serial-fallback', ...opts });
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
    openSession: async () => session,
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
    expect(unitsFor([step(), step({ label: 'e2e', command: 'npm run e2e' })], 'o/r', '/w')).toEqual(
      [
        {
          key: { repo: 'o/r', label: 'lint', variant: '' },
          cwd: '/w',
          command: 'npm run lint'
        },
        {
          key: { repo: 'o/r', label: 'e2e', variant: '' },
          cwd: '/w',
          command: 'npm run e2e'
        }
      ]
    );
  });
});

describe('runScheduledSteps', () => {
  it('returns [] and acquires nothing for an empty step list', async () => {
    const r = rig([]);
    expect(await runScheduledSteps([], r.deps)).toEqual([]);
    expect(r.session.acquired).toEqual([]);
  });

  it('runs every passing step under its own grant, its output live, and closes the session', async () => {
    const r = rig([attempt(), attempt({ outcome: 'allowed-stderr' })], { env: TELEMETRY });
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out).toEqual([
      { label: 'a', outcome: 'passed', exitCode: 0, durationMs: 5, waitMs: 30, rerun: null },
      { label: 'b', outcome: 'allowed-stderr', exitCode: 0, durationMs: 5, waitMs: 30, rerun: null }
    ]);
    expect(r.results).toEqual(out);
    expect(r.session.acquired.map((a) => a.unitIndex)).toEqual([0, 0]);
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
    expect(r.session.closed).toBe(true);
  });

  it.each(['failed', 'failed-stderr', 'timed-out'] as const)(
    'goes on after a %s step',
    async (outcome) => {
      const r = rig([attempt({ outcome, exitCode: 1 })]);
      const out = await runScheduledSteps([A, B], r.deps);
      expect(out.map((s) => s.outcome)).toEqual([
        outcome === 'timed-out' ? 'timed-out' : 'failed',
        'passed'
      ]);
      expect(r.ran.map((x) => x.label)).toEqual(['a', 'b']);
      expect(r.results).toEqual(out);
    }
  );

  it('stops at an interrupted step', async () => {
    const r = rig([attempt({ outcome: 'interrupted', exitCode: null })]);
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out.map((s) => s.outcome)).toEqual(['interrupted']);
    expect(r.ran.map((x) => x.label)).toEqual(['a']);
    expect(r.session.acquired).toHaveLength(1);
  });

  it.each([
    { outcome: 'failed-stderr', exitCode: 0, state: 'failed', shown: 'failed' },
    { outcome: 'timed-out', exitCode: null, state: 'timed-out', shown: 'timed-out' },
    { outcome: 'interrupted', exitCode: null, state: 'interrupted', shown: 'interrupted' }
  ] as const)(
    'releases a $outcome attempt as $state and shows $shown',
    async ({ outcome, exitCode, state, shown }) => {
      const r = rig([attempt({ outcome, exitCode, durationMs: 9 })]);
      const out = await runScheduledSteps([A], r.deps);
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
  const LINE_1 =
    '[chreode] a failed while other work was running; rerunning it after the other steps';
  const LINE_2 = '[chreode] a passed on the rerun: recorded as a flake';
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

  it('reruns a co-run failure after the other steps, sharing the machine', async () => {
    const r = rig([FAILED, attempt(), attempt({ durationMs: 20 })], {
      coRan: [true],
      env: TELEMETRY
    });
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
    expect(r.ran.map((x) => x.label)).toEqual(['a', 'b', 'a']);
    expect(r.session.acquired[2]).toEqual({
      unitIndex: 0,
      attempt: 2,
      exclusive: false,
      maxWaitMs: null
    });
    expect(r.session.started.map((s) => s.grantId)).toEqual(['g1', 'g2', 'g3']);
    expect(r.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: 1, durationMs: 50 } },
      { grantId: 'g2', outcome: { state: 'passed', exitCode: 0, durationMs: 5 } },
      { grantId: 'g3', outcome: { state: 'passed', exitCode: 0, durationMs: 20 } }
    ]);
    expect(r.logs).toEqual([LINE_1, LINE_2]);
    // Once per step, when its result is final.
    expect(r.results).toEqual([out[1], out[0]]);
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

  it('gives a failing rerun outcome to the step', async () => {
    const flake = flakes([{ type: 'failure', event: E1 }], 'h');
    const r = rig(
      [FAILED, attempt({ outcome: 'timed-out', exitCode: null, durationMs: 70 })],
      { coRan: [true], env: TELEMETRY },
      flake.over
    );
    const out = await runScheduledSteps([A], r.deps);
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
    const out = await runScheduledSteps([A], r.deps);
    expect(out[0]).toMatchObject({ outcome: 'failed', rerun: { passed: false, exitCode: 0 } });
    expect(flake.events).toEqual([]);
  });

  it.each([new SchedulerWaitTimeout('no grant'), new SchedulerCancelled('cancelled')])(
    'keeps every first failure and asks no more when a rerun acquire rejects with %s',
    async (error) => {
      const r = rig([FAILED, FAILED], { coRan: [true, true], rejectAcquire: { at: 2, error } });
      const out = await runScheduledSteps([A, B], r.deps);
      expect(out).toEqual([
        { label: 'a', outcome: 'failed', exitCode: 1, durationMs: 50, waitMs: 60, rerun: null },
        { label: 'b', outcome: 'failed', exitCode: 1, durationMs: 50, waitMs: 30, rerun: null }
      ]);
      expect(r.logs.at(-1)).toBe(
        `[chreode] a could not be rerun (${error.message}); keeping its failure`
      );
      expect(r.ran).toHaveLength(2);
      expect(r.session.acquired).toHaveLength(3);
      expect(r.results).toEqual(out);
    }
  );

  it('an interrupted step drops the reruns and keeps their failures', async () => {
    const r = rig([FAILED, attempt({ outcome: 'interrupted', exitCode: null })], {
      coRan: [true]
    });
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out.map((s) => s.outcome)).toEqual(['failed', 'interrupted']);
    expect(r.session.acquired).toHaveLength(2);
    expect(r.results).toEqual([out[1], out[0]]);
  });

  it('an interrupted rerun starts no other', async () => {
    const r = rig([FAILED, FAILED, attempt({ outcome: 'interrupted', exitCode: null })], {
      coRan: [true, true]
    });
    const out = await runScheduledSteps([A, B], r.deps);
    expect(out.map((s) => s.outcome)).toEqual(['interrupted', 'failed']);
    expect(r.ran).toHaveLength(3);
    expect(r.results).toEqual(out);
  });

  it('does not rerun a step with rerun: false', async () => {
    const r = rig([FAILED], { coRan: [true] });
    const out = await runScheduledSteps([step({ label: 'a', rerun: false }), B], r.deps);
    expect(out.map((s) => s.outcome)).toEqual(['failed', 'passed']);
    expect(r.ran.map((x) => x.label)).toEqual(['a', 'b']);
    expect(r.logs).toEqual([]);
  });

  it('ends allowed-stderr when the rerun does, with its rerun passed and the flake recorded', async () => {
    const flake = flakes([], 'h');
    const r = rig(
      [FAILED, attempt(), attempt({ outcome: 'allowed-stderr', durationMs: 20 })],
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
    await expect(runScheduledSteps([A], r.deps)).rejects.toBe(boom);
    expect(r.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: 1, durationMs: 50 } },
      { grantId: 'g2', outcome: { state: 'failed', exitCode: null, durationMs: 7 } }
    ]);
    // The failure it had is still reported.
    expect(r.results.map((s) => [s.outcome, s.rerun])).toEqual([['failed', null]]);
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

/** A run with a scheduler whose grants and steps end only when the test says so. */
function sideBySide(
  steps: PlannedStep[],
  opts: { mode?: SessionMode; held?: boolean; coRan?: boolean } = {},
  over: Partial<ScheduledRunDeps> = {}
) {
  const events: string[] = [];
  const logs: string[] = [];
  const waits: (string | null)[] = [];
  const results: string[] = [];
  const kept: boolean[] = [];
  const signals = new EventEmitter();
  const grants = new Map<string, () => void>();
  const ends = new Map<string, (a: StepAttempt | Error) => void>();
  const hears = new Map<string, (text: string | null) => void>();
  const asks = new Map<string, () => void>();
  const signalled: string[] = [];
  const deps: ScheduledRunDeps = {
    signals,
    openSession: async ({ label }, onWait) => {
      events.push(`open ${label}`);
      hears.set(label, onWait);
      let refuse: (e: Error) => void = () => {};
      return {
        mode: opts.mode ?? 'scheduled',
        acquire: (_, o) =>
          new Promise((resolve, reject) => {
            events.push(`want ${label}${o?.attempt === 2 ? ' again' : ''}`);
            refuse = reject;
            const grant = () =>
              resolve({
                id: label,
                env: {},
                started: () => {},
                onRequeue: (fn) => void asks.set(label, fn),
                release: async ({ state }) => {
                  events.push(`release ${label} ${state}`);
                  return { coRan: opts.coRan ?? false };
                }
              });
            if (opts.held) grants.set(label, grant);
            else grant();
          }),
        close: async () => {
          events.push(`close ${label}`);
          refuse(new SchedulerCancelled('the run was cancelled'));
        }
      };
    },
    runStep: (s, _env, _onSpawn, { keepOutput, stop }) =>
      new Promise((resolve, reject) => {
        stop.addEventListener('abort', () => signalled.push(s.label));
        events.push(`run ${s.label}`);
        kept.push(keepOutput);
        ends.set(s.label, (a) => (a instanceof Error ? reject(a) : resolve(a)));
      }),
    readTelemetry: () => [],
    appendFlake: null,
    sha: null,
    now: () => T0,
    log: (m) => void logs.push(m),
    onWait: (text) => void waits.push(text),
    onStep: (r) => void results.push(`${r.label} ${r.outcome}`),
    ...over
  };
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return {
    events,
    logs,
    waits,
    results,
    kept,
    signalled,
    signals,
    askToStop: (label: string) => asks.get(label)!(),
    done: runScheduledSteps(steps, deps),
    settled,
    started: () => events.filter((e) => e.startsWith('run ')).map((e) => e.slice(4)),
    async grant(label: string) {
      hears.get(label)!(null);
      grants.get(label)!();
      await settled();
    },
    hear: (label: string, text: string) => hears.get(label)!(text),
    async end(label: string, how: StepAttempt | Error = attempt()) {
      ends.get(label)!(how);
      await settled();
    }
  };
}
const C = step({ label: 'c' });
const FAIL = attempt({ outcome: 'failed', exitCode: 1 });
const INTERRUPTED = attempt({ outcome: 'interrupted', exitCode: null });

describe('a run with a scheduler', () => {
  it('asks for every free step at once, each in a session of its own, the first opened first', async () => {
    const r = sideBySide([A, B, C]);
    await r.settled();
    expect(r.events.slice(0, 2)).toEqual(['open a', 'want a']);
    expect(r.started()).toEqual(['a', 'b', 'c']);
    await r.end('c');
    await r.end('a');
    await r.end('b');
    expect((await r.done).map((s) => s.label)).toEqual(['a', 'b', 'c']);
    expect(r.results).toEqual(['c passed', 'a passed', 'b passed']);
    expect(r.kept).toEqual([true, true, true]);
    expect(r.events.filter((e) => e.startsWith('close'))).toEqual([
      'close c',
      'close a',
      'close b'
    ]);
  });

  it.each([attempt(), FAIL])('a step waits for those it comes after: %j', async (how) => {
    const r = sideBySide([step({ label: 'a', after: ['b', 'c', 'not-planned'] }), B, C]);
    await r.settled();
    expect(r.started()).toEqual(['b', 'c']);
    await r.end('b', how);
    expect(r.started()).toEqual(['b', 'c']);
    await r.end('c');
    expect(r.events).toContain('run a');
    await r.end('a');
    expect((await r.done).map((s) => s.label)).toEqual(['a', 'b', 'c']);
  });

  it.each(['serial-fallback', 'inherited'] as const)(
    'runs one step at a time in a %s session, each closed before the next opens',
    async (mode) => {
      const r = sideBySide([step({ label: 'a', after: ['c'] }), B, C], { mode });
      await r.settled();
      for (const label of ['c', 'a', 'b']) await r.end(label);
      await r.done;
      expect(r.events).toEqual(
        ['c', 'a', 'b'].flatMap((l) => [
          `open ${l}`,
          `want ${l}`,
          `run ${l}`,
          `release ${l} passed`,
          `close ${l}`
        ])
      );
      expect(r.kept).toEqual([false, false, false]);
    }
  );

  it('leaves the output of a lone step live', async () => {
    const r = sideBySide([A]);
    await r.settled();
    await r.end('a');
    await r.done;
    expect(r.kept).toEqual([false]);
  });

  it('reruns after every first attempt, one at a time in plan order, in new sessions', async () => {
    const r = sideBySide([A, B, C], { coRan: true });
    await r.settled();
    await r.end('b', FAIL);
    await r.end('a', FAIL);
    expect(r.started()).toEqual(['a', 'b', 'c']);
    const before = r.events.length;
    await r.end('c');
    await r.end('a');
    await r.end('b', FAIL);
    const out = await r.done;
    expect(r.events.slice(before)).toEqual([
      'release c passed',
      'close c',
      ...['a passed', 'b failed'].flatMap((end) => {
        const label = end[0];
        return [
          `open ${label}`,
          `want ${label} again`,
          `run ${label}`,
          `release ${end}`,
          `close ${label}`
        ];
      })
    ]);
    expect(out.map((s) => s.outcome)).toEqual(['passed-on-rerun', 'failed', 'passed']);
    expect(r.results).toEqual(['c passed', 'a passed-on-rerun', 'b failed']);
  });

  it('a signal refuses the waiting steps at once and waits for the running one', async () => {
    const r = sideBySide([A, B, step({ label: 'c', after: ['a'] })], { held: true });
    await r.settled();
    await r.grant('a');
    r.signals.emit('SIGINT');
    await r.settled();
    expect(r.events).toContain('close b');
    await r.end('a', INTERRUPTED);
    const out = await r.done;
    expect(r.started()).toEqual(['a']);
    expect(out.map((s) => [s.label, s.outcome])).toEqual([
      ['a', 'interrupted'],
      ['b', 'interrupted']
    ]);
    expect(r.events).not.toContain('open c');
    expect(r.signals.listenerCount('SIGINT')).toBe(0);
  });

  it('a signal as the last running step passes still leaves the run interrupted', async () => {
    const r = sideBySide([A, step({ label: 'b', after: ['a'] })]);
    await r.settled();
    r.signals.emit('SIGTERM');
    await r.end('a');
    expect((await r.done).map((s) => s.outcome)).toEqual(['passed', 'interrupted']);
  });

  it('a step that throws starts nothing more, waits for the others, then rethrows', async () => {
    const boom = new Error('boom');
    const r = sideBySide([A, B, step({ label: 'c', after: ['a'] })]);
    await r.settled();
    let over = false;
    const thrown = r.done.catch((e: unknown) => ((over = true), e));
    await r.end('a', boom);
    expect(over).toBe(false);
    await r.end('b');
    expect(await thrown).toBe(boom);
    expect(r.started()).toEqual(['a', 'b']);
    expect(r.results).toEqual(['b passed']);
    expect(r.events).toContain('release a failed');
  });

  it('passes on one wait: none while a step runs, else that of the first waiting step', async () => {
    const r = sideBySide([A, B, C], { held: true });
    await r.settled();
    r.hear('b', 'waiting for memory');
    r.hear('b', 'waiting for memory');
    r.hear('a', 'waiting for cores');
    await r.grant('a');
    r.hear('c', 'waiting for cores');
    await r.end('a');
    await r.grant('b');
    await r.grant('c');
    await r.end('b');
    await r.end('c');
    await r.done;
    expect(r.waits).toEqual([
      'waiting for memory',
      'waiting for cores',
      null,
      'waiting for memory',
      null
    ]);
    expect(r.logs).toEqual([
      '[chreode] b: waiting for memory',
      '[chreode] a: waiting for cores',
      '[chreode] b: waiting for memory'
    ]);
  });
});

describe('a step stopped to free memory', () => {
  const REQUEUED = attempt({ outcome: 'requeued', exitCode: null });
  const LINE = (label: string) => `[chreode] ${label}: stopped to free memory; it will run again`;

  it('asks again in the same session, and counts as one step with one result', async () => {
    const clock = { t: T0 };
    const r = sideBySide([A, B], { held: true }, { now: () => clock.t });
    await r.settled();
    clock.t += 10;
    await r.grant('a');
    await r.grant('b');
    r.askToStop('b');
    expect(r.signalled).toEqual(['b']);
    const before = r.events.length;
    await r.end('b', REQUEUED);
    expect(r.events.slice(before)).toEqual(['release b requeued', 'want b']);
    expect(r.logs).toEqual([LINE('b')]);
    expect(r.results).toEqual([]);
    r.hear('b', 'waiting for memory');
    await r.end('a');
    expect(r.waits).toEqual(['waiting for memory']);
    clock.t += 5;
    await r.grant('b');
    await r.end('b');
    expect((await r.done)[1]).toEqual({
      label: 'b',
      outcome: 'passed',
      exitCode: 0,
      durationMs: 5,
      waitMs: 15,
      rerun: null
    });
    expect(r.results).toEqual(['a passed', 'b passed']);
    expect(r.events.filter((e) => e.endsWith(' b'))).toEqual([
      'open b',
      'want b',
      'run b',
      'want b',
      'run b',
      'close b'
    ]);
  });

  it('a stopped rerun asks for the rerun again, and is no second failure', async () => {
    const r = sideBySide([A], { coRan: true });
    await r.settled();
    await r.end('a', FAIL);
    await r.end('a', REQUEUED);
    await r.end('a');
    expect((await r.done).map((s) => s.outcome)).toEqual(['passed-on-rerun']);
    expect(r.events.filter((e) => e.startsWith('want'))).toEqual([
      'want a',
      'want a again',
      'want a again'
    ]);
    expect(r.logs.filter((l) => l === LINE('a'))).toHaveLength(1);
  });

  it('is interrupted, not asked for again, when the run is being interrupted', async () => {
    const r = sideBySide([A]);
    await r.settled();
    r.signals.emit('SIGINT');
    await r.end('a', REQUEUED);
    expect((await r.done).map((s) => s.outcome)).toEqual(['interrupted']);
    expect(r.events).toEqual(['open a', 'want a', 'run a', 'release a interrupted', 'close a']);
    expect(r.logs).toEqual([]);
  });

  it('has its whole process group gone before the grant is released', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chreode-requeue-'));
    const pipe = join(dir, 'pipe');
    execFileSync('mkfifo', [pipe]);
    // The child ignores SIGTERM and says so; the second time the step just ends.
    const command =
      `cd ${dir}; [ -e again ] && exit 0; touch again; ` +
      `(trap '' TERM; sh -c 'echo $$ > pipe; exec sleep 60') & wait`;
    const pids: number[] = [];
    const alive: boolean[] = [];
    const states: string[] = [];
    const exists = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const r = rig([], { mode: 'scheduled' });
    const acquire = r.session.acquire.bind(r.session);
    r.session.acquire = async (...args) => {
      const grant = await acquire(...args);
      return {
        ...grant,
        started: (pid) => void pids.push(pid),
        onRequeue: (ask) => {
          if (states.length > 0) return;
          void readFile(pipe, 'utf8').then((child) => {
            pids.push(Number(child));
            ask();
          });
        },
        release: (outcome) => {
          if (states.length === 0) alive.push(exists(-pids[0]!), exists(pids[1]!));
          states.push(outcome.state);
          return grant.release(outcome);
        }
      };
    };
    r.deps.runStep = stepRunner({ allowStderr: false, allowlist: [], env: process.env });
    const out = await runScheduledSteps([step({ label: 'a', command, timeoutMs: 30_000 })], r.deps);
    expect(alive).toEqual([false, false]);
    expect(states).toEqual(['requeued', 'passed']);
    expect(out.map((s) => s.outcome)).toEqual(['passed']);
  });
});

describe('failureLine', () => {
  const res = (label: string, over: Partial<StepResult> = {}): StepResult => ({
    label,
    outcome: 'failed',
    exitCode: 1,
    durationMs: 1,
    waitMs: 0,
    rerun: null,
    ...over
  });

  it('is null when every step passed', () => {
    expect(
      failureLine([
        res('a', { outcome: 'passed', exitCode: 0 }),
        res('b', { outcome: 'allowed-stderr', exitCode: 0 }),
        res('c', { outcome: 'passed-on-rerun' })
      ])
    ).toBeNull();
  });

  it('names every failure in one line, each as its last attempt ended', () => {
    expect(
      failureLine([
        res('lint'),
        res('ok', { outcome: 'passed', exitCode: 0 }),
        res('unit', { exitCode: 0 }),
        res('e2e', { outcome: 'timed-out', exitCode: null }),
        res('db', { rerun: { passed: false, exitCode: 3, durationMs: 1 } }),
        res('oom', { exitCode: null }),
        res('last', { outcome: 'interrupted', exitCode: null })
      ])
    ).toBe(
      '[chreode] FAILED at: lint (exit 1), unit (unexpected stderr), e2e (timed out), ' +
        'db (exit 3), oom (killed), last (interrupted)'
    );
  });
});
