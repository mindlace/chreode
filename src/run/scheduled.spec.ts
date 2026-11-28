import { describe, expect, it } from 'vitest';
import type { PlannedStep } from '../signoff/plan.js';
import type { ScheduledRunDeps, StepAttempt, StepResult } from '../scheduler/contract/index.js';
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
