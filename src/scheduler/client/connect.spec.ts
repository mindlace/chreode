import { beforeEach, describe, expect, it } from 'vitest';
import {
  fakeScheduler,
  flush,
  manualClock,
  testDeps,
  WELCOME,
  type FakeScheduler,
  type ManualClock,
  type TestDeps
} from './fake-scheduler.js';
import { connectScheduler, RETIRING_LINE, SchedulerUnavailable } from './connect.js';
import type { Channel } from './transport.js';

const deadline = 3_600_000;

describe('connectScheduler', () => {
  let sched: FakeScheduler;
  let clock: ManualClock;
  let deps: TestDeps;
  beforeEach(() => {
    sched = fakeScheduler();
    clock = manualClock();
    deps = testDeps(sched, clock);
  });

  it('connects, says hello and returns the welcome', async () => {
    const { welcome } = await connectScheduler(deps, { start: true, deadline });
    expect(welcome).toEqual(WELCOME);
    expect(sched.connectCalls).toEqual(['/tmp/s/sock']);
    expect(sched.last().received).toEqual([
      { type: 'hello', protocol: 1, chreodeVersion: '9.9.9', pid: 100, knows: ['no-cores'] }
    ]);
    expect(deps.spawned).toHaveLength(0);
  });

  it('starts the scheduler when nothing listens and retries every 100 ms', async () => {
    sched.listening = false;
    const connecting = connectScheduler(deps, { start: true, deadline });
    await flush();
    expect(deps.spawned.map((p) => p.socket)).toEqual(['/tmp/s/sock']);
    await clock.advance(100);
    expect(sched.connectCalls).toHaveLength(2);
    sched.listening = true;
    await clock.advance(100);
    expect((await connecting).welcome).toEqual(WELCOME);
    expect(deps.spawned).toHaveLength(1);
  });

  it('gives up ten seconds after starting it', async () => {
    sched.listening = false;
    const connecting = connectScheduler(deps, { start: true, deadline });
    const assertion = expect(connecting).rejects.toMatchObject({
      kind: 'no-start',
      message: 'it did not start within 10 s'
    });
    await flush();
    await clock.advance(10_000);
    await assertion;
    expect(clock.now()).toBe(10_000);
  });

  it('reports a spawnScheduler that throws', async () => {
    sched.listening = false;
    deps = testDeps(sched, clock, {
      spawnScheduler: () => {
        throw new Error('EACCES');
      }
    });
    await expect(connectScheduler(deps, { start: true, deadline })).rejects.toMatchObject({
      kind: 'no-start',
      message: 'it could not be started: EACCES'
    });
  });

  it('does not start a scheduler when start is false', async () => {
    sched.listening = false;
    await expect(connectScheduler(deps, { start: false, deadline })).rejects.toMatchObject({
      kind: 'not-running'
    });
    expect(deps.spawned).toHaveLength(0);
  });

  it('gives up when hello is not answered in five seconds', async () => {
    sched.respond = () => {};
    const connecting = connectScheduler(deps, { start: true, deadline });
    const assertion = expect(connecting).rejects.toMatchObject({
      kind: 'no-hello',
      message: 'it did not answer within 5 s'
    });
    await flush();
    await clock.advance(5_000);
    await assertion;
    expect(sched.last().closedByClient).toBe(true);
  });

  it('treats a close before the welcome as no answer', async () => {
    sched.respond = (_message, conn) => conn.drop();
    await expect(connectScheduler(deps, { start: true, deadline })).rejects.toMatchObject({
      kind: 'no-hello',
      message: 'it did not answer within 5 s'
    });
    expect(clock.now()).toBe(0);
  });

  it('treats an unexpected first message as no answer', async () => {
    sched.respond = (_message, conn) => conn.send({ type: 'status', status: {} as never });
    await expect(connectScheduler(deps, { start: true, deadline })).rejects.toMatchObject({
      kind: 'no-hello'
    });
    expect(sched.last().closedByClient).toBe(true);
  });

  it('on retiring closes, waits two seconds and connects again', async () => {
    let hellos = 0;
    sched.respond = (message, conn) => {
      if (message.type !== 'hello') return;
      hellos++;
      conn.send(hellos === 1 ? { type: 'retiring' } : WELCOME);
    };
    const connecting = connectScheduler(deps, { start: true, deadline });
    await flush();
    await clock.advance(1_999);
    expect(sched.connections).toHaveLength(1);
    await clock.advance(1);
    expect(sched.connections).toHaveLength(2);
    expect(sched.connections[0].closedByClient).toBe(true);
    expect((await connecting).welcome).toEqual(WELCOME);
  });

  it('with start false, a retiring answer ends it at once', async () => {
    sched.respond = (_message, conn) => conn.send({ type: 'retiring' });
    await expect(connectScheduler(deps, { start: false, deadline })).rejects.toMatchObject({
      kind: 'retiring',
      message: 'it is retiring'
    });
    expect(sched.connections).toHaveLength(1);
    expect(sched.last().closedByClient).toBe(true);
    expect(clock.now()).toBe(0);
  });

  it('starts its own scheduler when the retiring one has gone', async () => {
    sched.respond = (_message, conn) => {
      sched.listening = false;
      conn.send({ type: 'retiring' });
    };
    const connecting = connectScheduler(deps, { start: true, deadline });
    void connecting.catch(() => {});
    await flush();
    await clock.advance(2_000);
    expect(deps.spawned).toHaveLength(1);
  });

  it('stops the retiring loop at the deadline', async () => {
    sched.respond = (_message, conn) => conn.send({ type: 'retiring' });
    const connecting = connectScheduler(deps, { start: true, deadline: 6_000 });
    const assertion = expect(connecting).rejects.toMatchObject({
      kind: 'retiring',
      message: 'it was still retiring after the wait limit'
    });
    await flush();
    await clock.advance(6_000);
    await assertion;
  });

  describe('when an older chreode runs the scheduler', () => {
    const older = { ...WELCOME, chreodeVersion: '1.0.0' };
    const newest = { ...WELCOME, chreodeVersion: '9.9.9' };

    /** As released schedulers do: a hello with a higher protocol retires it, and it has no work. */
    function oldSchedulerRuns(): void {
      sched.listening = true;
      sched.respond = (message, conn) => {
        if (message.type !== 'hello') return;
        if (message.protocol === 1) {
          conn.send(older);
          return;
        }
        sched.listening = false;
        conn.send({ type: 'retiring' });
        conn.drop();
      };
    }

    function newSchedulerStarts(): void {
      sched.listening = true;
      sched.respond = (message, conn) => {
        if (message.type === 'hello') conn.send(newest);
      };
    }

    it('retires it and starts its own', async () => {
      oldSchedulerRuns();
      const told: string[] = [];
      deps = testDeps(sched, clock, { spawnScheduler: newSchedulerStarts });
      const connecting = connectScheduler(deps, {
        start: true,
        deadline,
        onRetiring: (line) => told.push(line)
      });
      await flush();
      await clock.advance(1_000);
      expect((await connecting).welcome).toEqual(newest);
      expect(sched.connections[0].received).toMatchObject([
        { type: 'hello', protocol: 1 },
        { type: 'hello', protocol: 2 }
      ]);
      expect(told).toEqual([RETIRING_LINE]);
    });

    it('retires it again when an older client brings it back first', async () => {
      oldSchedulerRuns();
      let starts = 0;
      deps = testDeps(sched, clock, {
        spawnScheduler: () => (++starts === 1 ? oldSchedulerRuns() : newSchedulerStarts())
      });
      const connecting = connectScheduler(deps, { start: true, deadline });
      await flush();
      await clock.advance(2_000);
      expect((await connecting).welcome).toEqual(newest);
      expect(starts).toBe(2);
    });

    it('asks again every 200 ms while it finishes its work', async () => {
      sched.respond = (message, conn) => {
        if (message.type !== 'hello') return;
        if (message.protocol === 1 && sched.connections.length === 1) conn.send(older);
        else conn.send({ type: 'retiring' });
      };
      void connectScheduler(deps, { start: true, deadline: 1_000 }).catch(() => {});
      await flush();
      expect(sched.connections).toHaveLength(1);
      await clock.advance(200);
      expect(sched.connections).toHaveLength(2);
      await clock.advance(200);
      expect(sched.connections).toHaveLength(3);
      await clock.advance(1_000);
    });

    it('only looks when start is false', async () => {
      oldSchedulerRuns();
      const { welcome } = await connectScheduler(deps, { start: false, deadline });
      expect(welcome).toEqual(older);
      expect(sched.last().received).toHaveLength(1);
    });

    it('uses a newer one as it is', async () => {
      oldSchedulerRuns();
      deps = testDeps(sched, clock, { chreodeVersion: '0.9.0' });
      const { welcome } = await connectScheduler(deps, { start: true, deadline });
      expect(welcome).toEqual(older);
      expect(sched.last().received).toHaveLength(1);
    });
  });

  describe('when told to stop', () => {
    it('ends the start retries with no further connect', async () => {
      sched.listening = false;
      let stop = false;
      const connecting = connectScheduler(deps, { start: true, deadline, stopped: () => stop });
      const assertion = expect(connecting).rejects.toBeInstanceOf(SchedulerUnavailable);
      await flush();
      await clock.advance(100);
      expect(sched.connectCalls).toHaveLength(2);
      stop = true;
      sched.listening = true;
      await clock.advance(10_000);
      await assertion;
      expect(sched.connectCalls).toHaveLength(2);
      expect(sched.connections).toHaveLength(0);
      expect(deps.spawned).toHaveLength(1);
    });

    it('starts no scheduler once stopped during the first connect', async () => {
      let stop = false;
      deps = testDeps(sched, clock, {
        transport: {
          connect: (socketPath) => {
            stop = true;
            return Promise.reject(new Error(`connect ECONNREFUSED ${socketPath}`));
          }
        }
      });
      await expect(
        connectScheduler(deps, { start: true, deadline, stopped: () => stop })
      ).rejects.toBeInstanceOf(SchedulerUnavailable);
      expect(deps.spawned).toHaveLength(0);
    });

    it('closes a channel it gets once stopped', async () => {
      let stop = false;
      sched.respond = (message, conn) => {
        if (message.type !== 'hello') return;
        stop = true;
        conn.send(WELCOME);
      };
      await expect(
        connectScheduler(deps, { start: true, deadline, stopped: () => stop })
      ).rejects.toBeInstanceOf(SchedulerUnavailable);
      expect(sched.connections).toHaveLength(1);
      expect(sched.last().closedByClient).toBe(true);
    });

    it('ends the retiring loop with no further connect', async () => {
      let stop = false;
      sched.respond = (_message, conn) => {
        stop = true;
        conn.send({ type: 'retiring' });
      };
      const connecting = connectScheduler(deps, { start: true, deadline, stopped: () => stop });
      const assertion = expect(connecting).rejects.toBeInstanceOf(SchedulerUnavailable);
      await flush();
      await clock.advance(10_000);
      await assertion;
      expect(sched.connections).toHaveLength(1);
      expect(sched.last().closedByClient).toBe(true);
      expect(deps.spawned).toHaveLength(0);
    });
  });

  describe('the retiring line', () => {
    const line = '[chreode] waiting for an older scheduler to finish its work';

    it('tells onRetiring once across several retiring answers', async () => {
      const told: string[] = [];
      let hellos = 0;
      sched.respond = (message, conn) => {
        if (message.type !== 'hello') return;
        hellos++;
        conn.send(hellos <= 3 ? { type: 'retiring' } : WELCOME);
      };
      const connecting = connectScheduler(deps, {
        start: true,
        deadline,
        onRetiring: (l) => told.push(l)
      });
      await flush();
      await clock.advance(6_000);
      expect((await connecting).welcome).toEqual(WELCOME);
      expect(told).toEqual([line]);
      expect(deps.logs).toEqual([]);
    });

    it('tells nothing when the first answer is welcome, or when start is false', async () => {
      const told: string[] = [];
      await connectScheduler(deps, { start: true, deadline, onRetiring: (l) => told.push(l) });
      sched.respond = (_message, conn) => conn.send({ type: 'retiring' });
      await expect(
        connectScheduler(deps, { start: false, deadline, onRetiring: (l) => told.push(l) })
      ).rejects.toMatchObject({ kind: 'retiring' });
      expect(told).toEqual([]);
    });
  });

  describe('when its signal aborts', () => {
    it('ends the start retries at once, with no further connect', async () => {
      const controller = new AbortController();
      sched.listening = false;
      const connecting = connectScheduler(deps, {
        start: true,
        deadline,
        signal: controller.signal
      });
      const assertion = expect(connecting).rejects.toBeInstanceOf(SchedulerUnavailable);
      await flush();
      await clock.advance(150);
      controller.abort();
      await assertion;
      expect(clock.now()).toBe(150);
      sched.listening = true;
      await clock.advance(10_000);
      expect(sched.connectCalls).toHaveLength(2);
      expect(sched.connections).toHaveLength(0);
    });

    it('ends the hello wait at once and closes the connection', async () => {
      const controller = new AbortController();
      sched.respond = () => {};
      const connecting = connectScheduler(deps, {
        start: true,
        deadline,
        signal: controller.signal
      });
      const assertion = expect(connecting).rejects.toBeInstanceOf(SchedulerUnavailable);
      await flush();
      await clock.advance(1_000);
      controller.abort();
      await assertion;
      expect(clock.now()).toBe(1_000);
      expect(sched.last().closedByClient).toBe(true);
    });

    it('ends the retiring wait at once, with no further connect', async () => {
      const controller = new AbortController();
      sched.respond = (_message, conn) => conn.send({ type: 'retiring' });
      const connecting = connectScheduler(deps, {
        start: true,
        deadline,
        signal: controller.signal
      });
      const assertion = expect(connecting).rejects.toBeInstanceOf(SchedulerUnavailable);
      await flush();
      await clock.advance(500);
      controller.abort();
      await assertion;
      expect(clock.now()).toBe(500);
      await clock.advance(10_000);
      expect(sched.connections).toHaveLength(1);
      expect(deps.spawned).toHaveLength(0);
    });

    it('closes a connect still in flight when it aborts', async () => {
      const controller = new AbortController();
      let arrive: () => void = () => {};
      deps = testDeps(sched, clock, {
        transport: {
          connect: (socketPath) =>
            new Promise<Channel>((resolve) => {
              arrive = () => resolve(sched.transport.connect(socketPath));
            })
        }
      });
      const connecting = connectScheduler(deps, {
        start: true,
        deadline,
        signal: controller.signal
      });
      const assertion = expect(connecting).rejects.toBeInstanceOf(SchedulerUnavailable);
      await flush();
      controller.abort();
      await assertion;
      arrive();
      await flush();
      expect(sched.connections).toHaveLength(1);
      expect(sched.last().closedByClient).toBe(true);
      expect(sched.last().received).toEqual([]);
    });
  });

  it('closes a connect that resolves after the start limit', async () => {
    let calls = 0;
    let arrive: () => void = () => {};
    deps = testDeps(sched, clock, {
      transport: {
        connect: (socketPath) => {
          calls++;
          if (calls === 1) return Promise.reject(new Error('connect ECONNREFUSED'));
          return new Promise<Channel>((resolve) => {
            arrive = () => resolve(sched.transport.connect(socketPath));
          });
        }
      }
    });
    const connecting = connectScheduler(deps, { start: true, deadline });
    const assertion = expect(connecting).rejects.toMatchObject({
      kind: 'no-start',
      message: 'it did not start within 10 s'
    });
    await flush();
    await clock.advance(10_000);
    await assertion;
    expect(calls).toBe(2);
    arrive();
    await flush();
    expect(sched.connections).toHaveLength(1);
    expect(sched.last().closedByClient).toBe(true);
  });
});
