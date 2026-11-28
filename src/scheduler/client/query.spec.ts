import { beforeEach, describe, expect, it } from 'vitest';
import type { SchedulerStatus } from '../contract/protocol.js';
import {
  fakeScheduler,
  manualClock,
  testDeps,
  WELCOME,
  type FakeScheduler,
  type ManualClock,
  type TestDeps
} from './fake-scheduler.js';
import { flush } from './fake-scheduler.js';
import { queryStatus, STATUS_LIMIT_MS } from './query.js';

const status: SchedulerStatus = {
  schedulerPid: 4242,
  chreodeVersion: '0.0.0-test',
  policy: 'default',
  braked: [],
  sample: null,
  running: [],
  waiting: []
};

describe('queryStatus', () => {
  let sched: FakeScheduler;
  let clock: ManualClock;
  let deps: TestDeps;
  beforeEach(() => {
    sched = fakeScheduler();
    clock = manualClock();
    deps = testDeps(sched, clock);
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send(WELCOME);
      if (message.type === 'status') conn.send({ type: 'status', status });
    };
  });

  const sentTypes = (): string[] => sched.last().received.map((m) => m.type);

  it('gives null and starts nothing when no scheduler listens', async () => {
    sched.listening = false;
    expect(await queryStatus(deps)).toBeNull();
    expect(deps.spawned).toEqual([]);
  });

  it('gives the status and closes', async () => {
    expect(await queryStatus(deps)).toEqual(status);
    expect(sentTypes()).toEqual(['hello', 'status']);
    expect(sched.last().closedByClient).toBe(true);
  });

  it('gives null when the scheduler is retiring, without waiting', async () => {
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send({ type: 'retiring' });
    };
    expect(await queryStatus(deps)).toBeNull();
    expect(sched.connections).toHaveLength(1);
    expect(clock.now()).toBe(0);
    expect(sentTypes()).toEqual(['hello']);
    expect(sched.last().closedByClient).toBe(true);
    expect(deps.spawned).toEqual([]);
  });

  it('gives null when hello is not answered in five seconds', async () => {
    sched.respond = () => {};
    const query = queryStatus(deps);
    await flush();
    await clock.advance(STATUS_LIMIT_MS);
    expect(await query).toBeNull();
    expect(sentTypes()).toEqual(['hello']);
    expect(sched.last().closedByClient).toBe(true);
  });

  it('gives null when status is not answered in five seconds', async () => {
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send(WELCOME);
    };
    const query = queryStatus(deps);
    await flush();
    await clock.advance(STATUS_LIMIT_MS);
    expect(await query).toBeNull();
    expect(sentTypes()).toEqual(['hello', 'status']);
    expect(sched.last().closedByClient).toBe(true);
  });

  it('gives null when the connection closes before the status', async () => {
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send(WELCOME);
      if (message.type === 'status') conn.drop();
    };
    expect(await queryStatus(deps)).toBeNull();
    expect(sentTypes()).toEqual(['hello', 'status']);
  });

  it('gives null without connecting when the scheduler is disabled', async () => {
    const off = testDeps(sched, clock, { env: { CHREODE_NO_SCHEDULER: '1' } });
    expect(await queryStatus(off)).toBeNull();
    expect(sched.connectCalls).toEqual([]);
  });

  it('gives null when the answer to status is an error message', async () => {
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send(WELCOME);
      if (message.type === 'status') conn.send({ type: 'error', code: 'protocol', message: 'no' });
    };
    expect(await queryStatus(deps)).toBeNull();
    expect(sentTypes()).toEqual(['hello', 'status']);
    expect(sched.last().closedByClient).toBe(true);
  });

  it('answers the same with CHREODE_GRANT set', async () => {
    const granted = testDeps(sched, clock, {
      env: { CHREODE_SCHEDULER_DIR: '/tmp/s', CHREODE_GRANT: 'g1' }
    });
    expect(await queryStatus(granted)).toEqual(status);
    expect(sentTypes()).toEqual(['hello', 'status']);
    expect(sched.last().closedByClient).toBe(true);
  });
});
