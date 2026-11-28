import { beforeEach, describe, expect, it } from 'vitest';
import type { SchedulerStatus } from '../contract/protocol.js';
import {
  fakeScheduler,
  manualClock,
  testDeps,
  WELCOME,
  type FakeScheduler,
  type TestDeps
} from './fake-scheduler.js';
import { stopCommand } from './stop.js';

const status: SchedulerStatus = {
  schedulerPid: 4242,
  chreodeVersion: '0.0.0-test',
  policy: 'default',
  braked: [],
  sample: null,
  running: [],
  waiting: []
};

describe('stopCommand', () => {
  let sched: FakeScheduler;
  let deps: TestDeps;
  let killed: number[];
  let written: string[];
  const kill = (pid: number): void => {
    killed.push(pid);
  };
  const write = (text: string): void => {
    written.push(text);
  };
  beforeEach(() => {
    sched = fakeScheduler();
    deps = testDeps(sched, manualClock());
    killed = [];
    written = [];
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send(WELCOME);
      if (message.type === 'status') conn.send({ type: 'status', status });
    };
  });

  it('says so when no scheduler is running', async () => {
    sched.listening = false;
    expect(await stopCommand({}, null, { ...deps, kill, write })).toBe(0);
    expect(written).toEqual(['[chreode] no scheduler is running']);
    expect(killed).toEqual([]);
    expect(deps.spawned).toEqual([]);
  });

  it('sends no signal to a retiring scheduler', async () => {
    sched.respond = (message, conn) => {
      if (message.type === 'hello') conn.send({ type: 'retiring' });
    };
    expect(await stopCommand({}, null, { ...deps, kill, write })).toBe(0);
    expect(killed).toEqual([]);
    expect(written).toEqual(['[chreode] no scheduler is running']);
  });

  it('sends SIGTERM to the scheduler and says so', async () => {
    expect(await stopCommand({}, null, { ...deps, kill, write })).toBe(0);
    expect(killed).toEqual([4242]);
    expect(written).toEqual(['[chreode] sent SIGTERM to the scheduler (pid 4242)']);
  });

  it('says no scheduler is running when it exits before the signal reaches it', async () => {
    const gone = (): void => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    };
    expect(await stopCommand({}, null, { ...deps, kill: gone, write })).toBe(0);
    expect(written).toEqual(['[chreode] no scheduler is running']);
  });

  it('passes any other kill failure through', async () => {
    const failure = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    const denied = (): void => {
      throw failure;
    };
    await expect(stopCommand({}, null, { ...deps, kill: denied, write })).rejects.toBe(failure);
    expect(written).toEqual([]);
  });
});
