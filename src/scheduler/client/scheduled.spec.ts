import { describe, expect, it } from 'vitest';
import type { SchedulerMessage, UnitOutcome } from '../contract/protocol.js';
import { SchedulerCancelled, SchedulerWaitTimeout, type Session } from '../contract/session.js';
import type { UnitSpec } from '../contract/units.js';
import { describeWait } from '../contract/wait.js';
import { fakeScheduler, flush, manualClock, testDeps } from './fake-scheduler.js';
import { openSession } from './index.js';
import { RELEASE_LIMIT_MS, unavailableLine, waitLine } from './scheduled.js';

const outcome: UnitOutcome = { state: 'passed', exitCode: 0, durationMs: 12 };

function unit(label: string): UnitSpec {
  return {
    key: { repo: 'acme/app', label, variant: '' },
    cwd: '/work/app',
    command: `npm run ${label}`
  };
}

const request = { origin: 'signoff' as const, units: [unit('unit'), unit('e2e')] };

function grantFor(
  i: number,
  over: Partial<Extract<SchedulerMessage, { type: 'grant' }>> = {}
): SchedulerMessage {
  return {
    type: 'grant',
    grantId: 'g1',
    requestId: 'r1',
    unitIndex: i,
    attempt: 1,
    telemetryPath: '/tmp/s/telemetry/g1.jsonl',
    ...over
  };
}

async function open(over: Parameters<typeof testDeps>[2] = {}) {
  const sched = fakeScheduler();
  const clock = manualClock();
  const deps = testDeps(sched, clock, over);
  const session: Session = await openSession(request, deps);
  expect(session.mode).toBe('scheduled');
  return { sched, clock, deps, session, conn: sched.last() };
}

async function granted(over: Parameters<typeof testDeps>[2] = {}, unitIndex = 0) {
  const opened = await open(over);
  const acquiring = opened.session.acquire(unitIndex);
  await flush();
  opened.conn.send(grantFor(unitIndex));
  return { ...opened, grant: await acquiring };
}

describe('message lines', () => {
  it('formats the wait line and the unavailable line', () => {
    expect(waitLine('unit', 'waiting behind 2 other unit(s)')).toBe(
      '[chreode] unit: waiting behind 2 other unit(s)'
    );
    expect(unavailableLine('it is not running')).toBe(
      '[chreode] scheduler unavailable (it is not running); running serially'
    );
    expect(RELEASE_LIMIT_MS).toBe(5_000);
  });
});

describe('scheduled session', () => {
  it('tells the scheduler, on every connection, that its units may be stopped', async () => {
    const sched = fakeScheduler();
    const session = await openSession(
      { ...request, mayRequeue: true },
      testDeps(sched, manualClock())
    );
    expect(sched.last().received.at(-1)).toMatchObject({ request: { mayRequeue: true } });
    sched.last().drop();
    void session.acquire(0).catch(() => {});
    await flush();
    expect(sched.connections).toHaveLength(2);
    expect(sched.last().received.find((m) => m.type === 'enqueue')).toMatchObject({
      request: { mayRequeue: true }
    });
    await session.close();
  });

  it('hears that its grant is to be stopped, also when the word came first', async () => {
    const { conn, grant } = await granted();
    let asked = 0;
    conn.send({ type: 'requeue', grantId: 'other' });
    grant.onRequeue(() => (asked += 1));
    expect(asked).toBe(0);
    conn.send({ type: 'requeue', grantId: 'g1' });
    expect(asked).toBe(1);
    grant.onRequeue(() => (asked += 1));
    expect(asked).toBe(2);
  });

  it('asks for the same unit again once the stopped one is released', async () => {
    const { session, conn, grant } = await granted({}, 1);
    const releasing = grant.release({ state: 'requeued', exitCode: null, durationMs: 1 });
    conn.send({ type: 'released', grantId: 'g1', coRan: true });
    await releasing;
    const again = session.acquire(1);
    await flush();
    expect(conn.received.at(-1)).toMatchObject({ type: 'want', requestId: 'r1', unitIndex: 1 });
    conn.send(grantFor(1, { grantId: 'g2' }));
    expect((await again).id).toBe('g2');
  });

  it('sends want and resolves on the matching grant', async () => {
    const { session, conn } = await open();
    const acquiring = session.acquire(0);
    await flush();
    expect(conn.received.at(-1)).toEqual({
      type: 'want',
      requestId: 'r1',
      unitIndex: 0,
      attempt: 1,
      exclusive: false,
      holderPid: null
    });
    conn.send(grantFor(0));
    const grant = await acquiring;
    expect(grant.id).toBe('g1');
    expect(grant.env).toEqual({
      CHREODE_GRANT: 'g1',
      CHREODE_TELEMETRY: '/tmp/s/telemetry/g1.jsonl'
    });
  });

  it('puts the cores of the grant in the environment', async () => {
    const { session, conn } = await open();
    const acquiring = session.acquire(0);
    await flush();
    conn.send(grantFor(0, { cores: 5 }));
    expect((await acquiring).env).toEqual({
      CHREODE_GRANT: 'g1',
      CHREODE_TELEMETRY: '/tmp/s/telemetry/g1.jsonl',
      CHREODE_CORES: '5'
    });
  });

  it('passes attempt and exclusive through', async () => {
    const { session, conn } = await open();
    const acquiring = session.acquire(1, { attempt: 2, exclusive: true });
    await flush();
    expect(conn.received.at(-1)).toEqual({
      type: 'want',
      requestId: 'r1',
      unitIndex: 1,
      attempt: 2,
      exclusive: true,
      holderPid: null
    });
    conn.send(grantFor(1, { attempt: 2 }));
    expect((await acquiring).id).toBe('g1');
  });

  it('ignores a grant for another request or another unit', async () => {
    const { session, conn, deps } = await open();
    let settled = false;
    const acquiring = session.acquire(1);
    void acquiring.then(() => (settled = true));
    await flush();
    conn.send(grantFor(1, { requestId: 'r0', grantId: 'g-other-request' }));
    conn.send(grantFor(0, { grantId: 'g-other-unit' }));
    await flush();
    expect(settled).toBe(false);
    expect(deps.waits).toEqual([]);
    conn.send(grantFor(1));
    expect((await acquiring).id).toBe('g1');
  });

  it('ignores a queued for another request', async () => {
    const { session, conn, deps } = await open();
    const acquiring = session.acquire(0);
    await flush();
    conn.send({ type: 'queued', requestId: 'r0', ahead: 1, reason: { kind: 'ahead', units: 1 } });
    conn.send(grantFor(0));
    await acquiring;
    expect(deps.waits).toEqual([null]);
    expect(deps.logs).toEqual([]);
  });

  it('quietWaits: reports the reason and prints nothing', async () => {
    const { session, conn, deps } = await open({ quietWaits: true });
    const acquiring = session.acquire(0);
    await flush();
    conn.send({ type: 'queued', requestId: 'r1', ahead: 1, reason: { kind: 'ahead', units: 1 } });
    conn.send(grantFor(0));
    await acquiring;
    expect(deps.waits).toEqual([describeWait({ kind: 'ahead', units: 1 }), null]);
    expect(deps.logs).toEqual([]);
  });

  it('reports each queued reason and logs a changed one once', async () => {
    const { session, conn, deps } = await open();
    const ahead = { kind: 'ahead', units: 2 } as const;
    const ceiling = { kind: 'ceiling', running: 3, max: 3 } as const;
    const acquiring = session.acquire(0);
    await flush();
    conn.send({ type: 'queued', requestId: 'r1', ahead: 2, reason: ahead });
    conn.send({ type: 'queued', requestId: 'r1', ahead: 2, reason: ahead });
    conn.send({ type: 'queued', requestId: 'r1', ahead: 0, reason: ceiling });
    conn.send(grantFor(0));
    await acquiring;
    expect(deps.waits).toEqual([
      describeWait(ahead),
      describeWait(ahead),
      describeWait(ceiling),
      null
    ]);
    expect(deps.logs).toEqual([
      `[chreode] unit: ${describeWait(ahead)}`,
      `[chreode] unit: ${describeWait(ceiling)}`
    ]);
  });

  it('started sends the process tree', async () => {
    const { grant, conn } = await granted();
    grant.started(500, 500);
    expect(conn.received.at(-1)).toEqual({
      type: 'started',
      grantId: 'g1',
      rootPid: 500,
      pgid: 500
    });
  });

  it('release sends the outcome and resolves with coRan', async () => {
    const { grant, conn } = await granted();
    const releasing = grant.release(outcome);
    expect(conn.received.at(-1)).toEqual({ type: 'release', grantId: 'g1', outcome });
    conn.send({ type: 'released', grantId: 'other', coRan: false });
    conn.send({ type: 'released', grantId: 'g1', coRan: true });
    expect(await releasing).toEqual({ coRan: true });
  });

  it('release gives coRan false after five silent seconds and says so', async () => {
    const { grant, clock, deps } = await granted();
    let settled = false;
    const releasing = grant.release(outcome);
    void releasing.then(() => (settled = true));
    await clock.advance(4_999);
    expect(settled).toBe(false);
    await clock.advance(1);
    expect(await releasing).toEqual({ coRan: false });
    expect(deps.logs).toContain('[chreode] the scheduler did not answer the release of unit');
  });

  it('rejects with SchedulerWaitTimeout at the session limit', async () => {
    const { session, conn, clock } = await open({ maxWaitMs: 1_000 });
    const acquiring = session.acquire(0);
    const assertion = expect(acquiring).rejects.toBeInstanceOf(SchedulerWaitTimeout);
    await clock.advance(999);
    expect(conn.closedByClient).toBe(false);
    await clock.advance(1);
    await assertion;
    expect(conn.received.at(-1)).toEqual({ type: 'cancel', requestId: 'r1' });
    expect(conn.received.filter((m) => m.type === 'cancel')).toHaveLength(1);
    expect(conn.closedByClient).toBe(true);
  });

  it('uses the limit given to acquire in place of the session limit', async () => {
    const { session, conn, clock } = await open();
    const acquiring = session.acquire(0, { maxWaitMs: 50 });
    const assertion = expect(acquiring).rejects.toBeInstanceOf(SchedulerWaitTimeout);
    await clock.advance(50);
    await assertion;
    expect(clock.now()).toBe(50);
    expect(conn.received.at(-1)).toEqual({ type: 'cancel', requestId: 'r1' });
    expect(conn.closedByClient).toBe(true);
  });

  it('rejects with SchedulerCancelled when the signal aborts during the wait', async () => {
    const controller = new AbortController();
    const { session, conn } = await open({ signal: controller.signal });
    const acquiring = session.acquire(0);
    const assertion = expect(acquiring).rejects.toBeInstanceOf(SchedulerCancelled);
    await flush();
    expect(conn.received.at(-1)?.type).toBe('want');
    controller.abort();
    await assertion;
    expect(conn.received.at(-1)).toEqual({ type: 'cancel', requestId: 'r1' });
    expect(conn.closedByClient).toBe(true);
  });

  it('rejects the acquire with the text of an error message', async () => {
    const { session, conn } = await open();
    const acquiring = session.acquire(0);
    await flush();
    conn.send({ type: 'error', code: 'unknown-request', message: 'no such request' });
    await expect(acquiring).rejects.toThrow('no such request');
    expect(conn.closedByClient).toBe(false);
    const again = session.acquire(0);
    await flush();
    conn.send(grantFor(0));
    expect((await again).id).toBe('g1');
  });

  it('close cancels a request with units left and closes the connection', async () => {
    const { session, conn, grant } = await granted();
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: false });
    await releasing;
    await session.close();
    expect(conn.received.at(-1)).toEqual({ type: 'cancel', requestId: 'r1' });
    expect(conn.closedByClient).toBe(true);
  });

  it('close sends no cancel once the last unit has been released', async () => {
    const { session, conn, grant } = await granted({}, 1);
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: false });
    await releasing;
    await session.close();
    expect(conn.received.filter((m) => m.type === 'cancel')).toEqual([]);
    expect(conn.closedByClient).toBe(true);
  });

  const cancelOf = { type: 'cancel', requestId: 'r1' };

  it('close sends cancel with a first want pending', async () => {
    const { session, conn } = await open();
    void session.acquire(0).catch(() => {});
    await flush();
    await session.close();
    expect(conn.received.filter((m) => m.type === 'cancel')).toEqual([cancelOf]);
    expect(conn.closedByClient).toBe(true);
  });

  it('close sends cancel with units not yet released', async () => {
    const { session, conn, grant } = await granted();
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: false });
    await releasing;
    await session.close();
    expect(conn.received.filter((m) => m.type === 'cancel')).toEqual([cancelOf]);
    expect(conn.closedByClient).toBe(true);
  });

  it('close sends no cancel once the last unit is released and nothing is pending or held', async () => {
    const { session, conn, grant } = await granted({}, 1);
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: false });
    await releasing;
    await session.close();
    expect(conn.received.filter((m) => m.type === 'cancel')).toEqual([]);
    expect(conn.closedByClient).toBe(true);
  });

  it('grants the rerun of an earlier unit after the last one is released', async () => {
    const { session, conn, grant } = await granted({}, 1);
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: false });
    await releasing;
    const rerunning = session.acquire(0, { attempt: 2 });
    await flush();
    conn.send(grantFor(0, { grantId: 'g2', attempt: 2 }));
    expect((await rerunning).id).toBe('g2');
    expect(conn.received.filter((m) => m.type === 'want').at(-1)).toMatchObject({
      unitIndex: 0,
      attempt: 2,
      exclusive: false
    });
  });

  it('close sends cancel while the rerun want of the last unit is pending', async () => {
    const { session, conn, grant } = await granted({}, 1);
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: false });
    await releasing;
    void session.acquire(1, { attempt: 2 }).catch(() => {});
    await flush();
    await session.close();
    expect(conn.received.filter((m) => m.type === 'cancel')).toEqual([cancelOf]);
    expect(conn.closedByClient).toBe(true);
  });

  it('close sends cancel while the rerun grant of the last unit is held', async () => {
    const { session, conn, grant } = await granted({}, 1);
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: false });
    await releasing;
    const rerunning = session.acquire(1, { attempt: 2 });
    await flush();
    conn.send(grantFor(1, { grantId: 'g2', attempt: 2 }));
    await rerunning;
    await session.close();
    expect(conn.received.filter((m) => m.type === 'cancel')).toEqual([cancelOf]);
    expect(conn.closedByClient).toBe(true);
  });

  it('close is safe twice', async () => {
    const { session, conn } = await open();
    await session.close();
    await session.close();
    expect(conn.received.filter((m) => m.type === 'cancel')).toEqual([
      { type: 'cancel', requestId: 'r1' }
    ]);
    expect(conn.closedByClient).toBe(true);
  });

  it('close while an acquire is pending rejects it with SchedulerCancelled and connects to nothing new', async () => {
    const { session, sched } = await open();
    const acquiring = session.acquire(0);
    await flush();
    await session.close();
    await expect(acquiring).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(sched.connections).toHaveLength(1);
  });

  it('after close, acquire rejects with SchedulerCancelled and sends nothing', async () => {
    const { session, conn } = await open();
    await session.close();
    const sent = conn.received.length;
    await expect(session.acquire(0)).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(conn.received).toHaveLength(sent);
  });

  it('after close, started does nothing and release gives coRan false', async () => {
    const { session, conn, grant, clock } = await granted();
    await session.close();
    const sent = conn.received.length;
    expect(() => grant.started(500, null)).not.toThrow();
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    expect(conn.received).toHaveLength(sent);
    expect(clock.now()).toBe(0);
  });

  it('close resolves a release that is still waiting with coRan false', async () => {
    const { session, grant } = await granted();
    const releasing = grant.release(outcome);
    await session.close();
    expect(await releasing).toEqual({ coRan: false });
  });
});

describe('a release the scheduler cannot answer', () => {
  it('an error message while a release waits resolves it with coRan false and logs the text', async () => {
    const { grant, conn, clock, deps, session } = await granted();
    const releasing = grant.release(outcome);
    conn.send({ type: 'error', code: 'unknown-grant', message: 'no such grant' });
    expect(await releasing).toEqual({ coRan: false });
    expect(deps.logs).toContain(
      '[chreode] the scheduler answered the release of unit with an error: no such grant'
    );
    expect(clock.now()).toBe(0); // it did not wait out the five seconds
    expect(conn.closedByClient).toBe(false);
    const again = session.acquire(1);
    await flush();
    conn.send(grantFor(1, { grantId: 'g2' }));
    expect((await again).id).toBe('g2');
  });

  it('an error message still rejects a pending acquire, not a finished release', async () => {
    const { grant, conn, deps, session } = await granted();
    const releasing = grant.release(outcome);
    conn.send({ type: 'released', grantId: 'g1', coRan: true });
    expect(await releasing).toEqual({ coRan: true });
    const acquiring = session.acquire(1);
    await flush();
    conn.send({ type: 'error', code: 'unknown-request', message: 'no such request' });
    await expect(acquiring).rejects.toThrow('no such request');
    expect(deps.logs).toEqual([]);
  });

  it('a release whose send throws resolves with coRan false and the next acquire reconnects', async () => {
    const { grant, conn, clock, deps, sched, session } = await granted();
    conn.failNextSend();
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    expect(clock.now()).toBe(0);
    expect(conn.closedByClient).toBe(true);
    expect(deps.logs).toEqual([]);
    const acquiring = session.acquire(1);
    await flush();
    expect(sched.connections).toHaveLength(2);
    expect(sched.connections[1].received.slice(1).map((m) => m.type)).toEqual(['enqueue', 'want']);
    sched.connections[1].send(grantFor(1, { requestId: 'r2', grantId: 'g2' }));
    expect((await acquiring).id).toBe('g2');
    expect(session.mode).toBe('scheduled');
  });

  it('a started whose send throws does not throw', async () => {
    const { grant, conn, deps } = await granted();
    conn.failNextSend();
    expect(() => grant.started(500, 500)).not.toThrow();
    expect(conn.closedByClient).toBe(true);
    expect(deps.logs).toEqual(['[chreode] scheduler lost; unit keeps running']);
    const sent = conn.received.length;
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    expect(conn.received).toHaveLength(sent);
  });

  it('release never rejects: after close, after a loss, called twice', async () => {
    const closedFirst = await granted();
    await closedFirst.session.close();
    await expect(closedFirst.grant.release(outcome)).resolves.toEqual({ coRan: false });

    const lostFirst = await granted();
    lostFirst.conn.drop();
    await expect(lostFirst.grant.release(outcome)).resolves.toEqual({ coRan: false });

    const { grant, conn } = await granted();
    const first = grant.release(outcome);
    const sent = conn.received.length;
    await expect(grant.release(outcome)).resolves.toEqual({ coRan: false });
    expect(conn.received).toHaveLength(sent);
    conn.send({ type: 'released', grantId: 'g1', coRan: true });
    expect(await first).toEqual({ coRan: true });
  });

  it('a close whose cancel send throws resolves and closes the connection', async () => {
    const { session, conn } = await open();
    conn.failNextSend();
    await expect(session.close()).resolves.toBeUndefined();
    expect(conn.closedByClient).toBe(true);
    await expect(session.close()).resolves.toBeUndefined();
  });

  it('a wait limit whose cancel send throws still rejects with SchedulerWaitTimeout', async () => {
    const { session, conn, clock } = await open({ maxWaitMs: 100 });
    const acquiring = session.acquire(0);
    const assertion = expect(acquiring).rejects.toBeInstanceOf(SchedulerWaitTimeout);
    await flush();
    conn.failNextSend();
    await clock.advance(100);
    await assertion;
    expect(conn.closedByClient).toBe(true);
  });
});
