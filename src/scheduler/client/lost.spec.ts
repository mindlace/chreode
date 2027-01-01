import { describe, expect, it } from 'vitest';
import type { SchedulerMessage, UnitOutcome } from '../contract/protocol.js';
import { SchedulerCancelled, SchedulerWaitTimeout, type Session } from '../contract/session.js';
import type { UnitSpec } from '../contract/units.js';
import { fakeScheduler, flush, manualClock, testDeps, WELCOME } from './fake-scheduler.js';
import { openSession } from './index.js';

const outcome: UnitOutcome = { state: 'passed', exitCode: 0, durationMs: 12 };

function unit(label: string): UnitSpec {
  return {
    key: { repo: 'acme/app', label, variant: '' },
    cwd: '/work/app',
    command: `npm run ${label}`
  };
}

const request = { origin: 'signoff' as const, units: [unit('unit'), unit('e2e'), unit('lint')] };
// What an older scheduler needs beside each unit.
const sentUnits = request.units.map((u) => ({ ...u, holds: [] }));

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

async function granted(over: Parameters<typeof testDeps>[2] = {}) {
  const opened = await open(over);
  const acquiring = opened.session.acquire(0);
  await flush();
  opened.conn.send(grantFor(0));
  return { ...opened, grant: await acquiring };
}

describe('losing the scheduler while an acquire is pending', () => {
  it('reconnects, enqueues the whole request under a new id and wants the same unit', async () => {
    const { session, sched } = await open();
    const acquiring = session.acquire(1, { attempt: 2, exclusive: true });
    await flush();
    sched.connections[0].drop();
    await flush();
    expect(sched.connections[1].received).toEqual([
      { type: 'hello', protocol: 1, chreodeVersion: '9.9.9', pid: 100, knows: ['no-cores'] },
      {
        type: 'enqueue',
        request: {
          requestId: 'r2',
          origin: 'signoff',
          jobId: null,
          units: sentUnits,
          worktree: '/work/app'
        }
      },
      {
        type: 'want',
        requestId: 'r2',
        unitIndex: 1,
        attempt: 2,
        exclusive: true,
        holderPid: null
      }
    ]);
    sched.connections[1].send(grantFor(1, { requestId: 'r1' })); // the old id: ignored
    sched.connections[1].send(grantFor(1, { requestId: 'r2' }));
    expect((await acquiring).id).toBe('g1');
    expect(session.mode).toBe('scheduled');
  });

  it('falls back to serial on a second loss in the same acquire and carries on there', async () => {
    const { session, sched, deps } = await open();
    const acquiring = session.acquire(0);
    await flush();
    sched.connections[0].drop();
    await flush();
    expect(sched.connections).toHaveLength(2);
    sched.connections[1].drop();
    const grant = await acquiring;
    expect([session.mode, grant.id]).toEqual(['serial-fallback', 'serial']);
    expect(deps.locks).toEqual([{ path: '/tmp/s/leader.lock', acquired: 1, released: 0 }]);
    expect(deps.logs).toContain('[chreode] scheduler lost twice; running serially');
    expect(sched.connections).toHaveLength(2);
    await session.close();
    expect(deps.locks[0].released).toBe(1);
  });

  it('falls back when the scheduler cannot be reached again', async () => {
    const { session, sched, clock, deps } = await open();
    const acquiring = session.acquire(0);
    await flush();
    sched.listening = false;
    sched.connections[0].drop();
    await flush();
    await clock.advance(10_000);
    expect(deps.logs).toContain(
      '[chreode] scheduler unavailable (it did not start within 10 s); running serially'
    );
    expect((await acquiring).id).toBe('serial');
    expect(session.mode).toBe('serial-fallback');
  });

  it('counts the wait limit from the original call across a reconnection', async () => {
    const { session, sched, clock } = await open();
    let settled = false;
    const acquiring = session.acquire(0, { maxWaitMs: 1_000 });
    void acquiring.then(
      () => (settled = true),
      () => (settled = true)
    );
    const assertion = expect(acquiring).rejects.toBeInstanceOf(SchedulerWaitTimeout);
    await clock.advance(600);
    sched.connections[0].drop();
    await flush();
    expect(sched.connections[1].received.at(-1)?.type).toBe('want');
    await clock.advance(399);
    expect(settled).toBe(false);
    await clock.advance(1);
    await assertion;
    expect(clock.now()).toBe(1_000);
    expect(sched.connections[1].received.at(-1)).toEqual({ type: 'cancel', requestId: 'r2' });
    expect(sched.connections[1].closedByClient).toBe(true);
  });
  it('an acquire that ends while reconnecting connects to and enqueues nothing more', async () => {
    const { session, sched, clock, deps } = await open();
    const acquiring = session.acquire(0, { maxWaitMs: 1_000 });
    const assertion = expect(acquiring).rejects.toBeInstanceOf(SchedulerWaitTimeout);
    await flush();
    sched.listening = false;
    sched.connections[0].drop();
    await flush();
    await clock.advance(1_000);
    await assertion;
    const calls = sched.connectCalls.length;
    sched.listening = true;
    await clock.advance(20_000);
    expect(sched.connectCalls).toHaveLength(calls);
    expect(sched.connections).toHaveLength(1);
    expect(deps.spawned).toHaveLength(1);
  });

  it('an abort during a reconnection rejects with SchedulerCancelled and connects to nothing more', async () => {
    const controller = new AbortController();
    const { session, sched, clock, deps } = await open({ signal: controller.signal });
    const acquiring = session.acquire(0);
    const assertion = expect(acquiring).rejects.toBeInstanceOf(SchedulerCancelled);
    await flush();
    sched.listening = false;
    sched.connections[0].drop();
    await flush();
    await clock.advance(300);
    controller.abort();
    await assertion;
    const calls = sched.connectCalls.length;
    sched.listening = true;
    await clock.advance(20_000);
    expect(sched.connectCalls).toHaveLength(calls);
    expect(sched.connections).toHaveLength(1);
    expect(deps.locks).toEqual([]);
    expect(session.mode).toBe('scheduled');
  });
});

describe('a reconnection to a retiring scheduler', () => {
  it('a reconnection after a loss logs the retiring line once', async () => {
    const { session, sched, clock, deps } = await open();
    const acquiring = session.acquire(0);
    await flush();
    let hellos = 0;
    sched.respond = (message, conn) => {
      if (message.type !== 'hello') return;
      hellos++;
      conn.send(hellos <= 2 ? { type: 'retiring' } : WELCOME);
    };
    sched.connections[0].drop();
    await flush();
    await clock.advance(4_000);
    expect(hellos).toBe(3);
    expect(deps.logs).toEqual(['[chreode] waiting for an older scheduler to finish its work']);
    sched.last().send(grantFor(0, { requestId: 'r2' }));
    expect((await acquiring).id).toBe('g1');
    expect(session.mode).toBe('scheduled');
  });
});

describe('losing the scheduler while a grant is held', () => {
  it('logs and keeps running when the scheduler is lost while a grant is held', async () => {
    const { grant, conn, deps, sched } = await granted();
    const sent = conn.received.length;
    conn.drop();
    expect(deps.logs).toEqual(['[chreode] scheduler lost; unit keeps running']);
    grant.started(1, 1);
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    expect(conn.received).toHaveLength(sent);
    expect(sched.connections).toHaveLength(1);
  });

  it('resolves a release that was waiting when the scheduler is lost', async () => {
    const { grant, conn, clock, deps } = await granted();
    const releasing = grant.release(outcome);
    conn.drop();
    expect(await releasing).toEqual({ coRan: false });
    expect(clock.now()).toBe(0);
    expect(deps.logs).toEqual([]);
  });

  it("does not send an old grant's release on a new connection", async () => {
    const { session, grant, sched } = await granted();
    sched.connections[0].drop();
    const acquiring = session.acquire(1);
    await flush();
    const next = sched.connections[1];
    next.send(grantFor(1, { requestId: 'r2', grantId: 'g2' }));
    expect((await acquiring).id).toBe('g2');
    grant.started(1, 1);
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    expect(next.received.filter((m) => m.type === 'started' || m.type === 'release')).toEqual([]);
  });
});

describe('losing the scheduler while idle', () => {
  it('logs nothing when the scheduler is lost while idle', async () => {
    const { conn, deps, sched } = await open();
    conn.drop();
    await flush();
    expect(deps.logs).toEqual([]);
    expect(sched.connections).toHaveLength(1);
  });

  it('the next acquire after a loss reconnects and has its own one reconnection', async () => {
    const { session, sched, grant } = await granted();
    sched.connections[0].drop();
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    const acquiring = session.acquire(1);
    await flush();
    expect(sched.connections).toHaveLength(2);
    expect(sched.connections[1].received.slice(1)).toEqual([
      {
        type: 'enqueue',
        request: {
          requestId: 'r2',
          origin: 'signoff',
          jobId: null,
          units: sentUnits,
          worktree: '/work/app'
        }
      },
      {
        type: 'want',
        requestId: 'r2',
        unitIndex: 1,
        attempt: 1,
        exclusive: false,
        holderPid: null
      }
    ]);
    sched.connections[1].drop();
    await flush();
    expect(sched.connections).toHaveLength(3);
    expect(sched.connections[2].received.slice(1)).toEqual([
      {
        type: 'enqueue',
        request: {
          requestId: 'r3',
          origin: 'signoff',
          jobId: null,
          units: sentUnits,
          worktree: '/work/app'
        }
      },
      {
        type: 'want',
        requestId: 'r3',
        unitIndex: 1,
        attempt: 1,
        exclusive: false,
        holderPid: null
      }
    ]);
    sched.connections[2].send(grantFor(1, { requestId: 'r3', grantId: 'g3' }));
    expect((await acquiring).id).toBe('g3');
    expect(session.mode).toBe('scheduled');
  });

  it('the next acquire after a loss falls back when the scheduler cannot be reached', async () => {
    const { session, sched, clock, deps, grant } = await granted();
    sched.connections[0].drop();
    expect(await grant.release(outcome)).toEqual({ coRan: false });
    sched.listening = false;
    const acquiring = session.acquire(1);
    await flush();
    await clock.advance(10_000);
    expect(deps.logs).toContain(
      '[chreode] scheduler unavailable (it did not start within 10 s); running serially'
    );
    expect((await acquiring).id).toBe('serial');
    expect(session.mode).toBe('serial-fallback');
  });
});

describe('a send that throws', () => {
  it('a want whose send throws reconnects and wants the unit there', async () => {
    const { session, sched, conn } = await open();
    conn.failNextSend();
    const acquiring = session.acquire(0);
    await flush();
    expect(conn.closedByClient).toBe(true);
    expect(sched.connections).toHaveLength(2);
    expect(sched.connections[1].received.at(-1)).toEqual({
      type: 'want',
      requestId: 'r2',
      unitIndex: 0,
      attempt: 1,
      exclusive: false,
      holderPid: null
    });
    sched.connections[1].send(grantFor(0, { requestId: 'r2', grantId: 'g2' }));
    expect((await acquiring).id).toBe('g2');
  });
});

describe('a session that fell back', () => {
  it('a session that fell back rejects an acquire after close and takes no lock again', async () => {
    const { session, sched, deps } = await open();
    const acquiring = session.acquire(0);
    await flush();
    sched.connections[0].drop();
    await flush();
    sched.connections[1].drop();
    await acquiring;
    expect(session.mode).toBe('serial-fallback');
    await session.close();
    expect(deps.locks).toEqual([{ path: '/tmp/s/leader.lock', acquired: 1, released: 1 }]);
    await expect(session.acquire(1)).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(deps.locks).toEqual([{ path: '/tmp/s/leader.lock', acquired: 1, released: 1 }]);
    expect(sched.connections).toHaveLength(2);
    expect(sched.connections[1].received.map((m) => m.type)).toEqual(['hello', 'enqueue', 'want']);
  });
});
