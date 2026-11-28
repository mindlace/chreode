import { describe, expect, it } from 'vitest';
import { fakeScheduler, manualClock, testDeps, WELCOME } from './fake-scheduler.js';

describe('fakeScheduler', () => {
  it('rejects connect when not listening and records the path', async () => {
    const sched = fakeScheduler({ listening: false });
    await expect(sched.transport.connect('/x/sock')).rejects.toThrow();
    expect(sched.connectCalls).toEqual(['/x/sock']);
    expect(sched.connections).toHaveLength(0);
    expect(() => sched.last()).toThrow();
  });

  it('delivers send() to the client and records what the client sends', async () => {
    const sched = fakeScheduler();
    const channel = await sched.transport.connect('/x/sock');
    const got: unknown[] = [];
    channel.onMessage((m) => got.push(m));
    channel.send({ type: 'hello', protocol: 1, chreodeVersion: 'v', pid: 1 });
    expect(sched.last().received).toEqual([
      { type: 'hello', protocol: 1, chreodeVersion: 'v', pid: 1 }
    ]);
    expect(got).toEqual([WELCOME]);
    sched.last().send({ type: 'retiring' });
    expect(got).toEqual([WELCOME, { type: 'retiring' }]);
  });

  it('drop() runs the client close listeners; client close() sets closedByClient', async () => {
    const sched = fakeScheduler();
    const first = await sched.transport.connect('/x/sock');
    let closes = 0;
    first.onClose(() => closes++);
    sched.last().drop();
    expect(closes).toBe(1);
    expect(sched.last().closedByClient).toBe(false);
    const second = await sched.transport.connect('/x/sock');
    second.close();
    expect(sched.last().closedByClient).toBe(true);
  });

  it('failNextSend makes only the next client send throw, recording nothing', async () => {
    const sched = fakeScheduler();
    const channel = await sched.transport.connect('/x/sock');
    sched.last().failNextSend();
    expect(() => channel.send({ type: 'cancel', requestId: 'r1' })).toThrow('write EPIPE');
    expect(sched.last().received).toEqual([]);
    channel.send({ type: 'cancel', requestId: 'r2' });
    expect(sched.last().received).toEqual([{ type: 'cancel', requestId: 'r2' }]);
  });
});

describe('manualClock', () => {
  it('advance resolves sleeps in due order, including ones started on the way', async () => {
    const clock = manualClock();
    const pause = clock.sleep;
    const order: number[] = [];
    void pause(300).then(() => order.push(300));
    void pause(100).then(() => {
      order.push(100);
      void pause(100).then(() => order.push(200));
    });
    await clock.advance(250);
    expect(order).toEqual([100, 200]);
    expect(clock.now()).toBe(250);
  });
});

describe('testDeps', () => {
  it('counts lock use per path and numbers ids', async () => {
    const deps = testDeps(fakeScheduler(), manualClock());
    const release = await deps.lock('/tmp/s/leader.lock').acquire();
    expect(deps.locks).toEqual([{ path: '/tmp/s/leader.lock', acquired: 1, released: 0 }]);
    await release();
    expect(deps.locks).toEqual([{ path: '/tmp/s/leader.lock', acquired: 1, released: 1 }]);
    expect([deps.newId(), deps.newId()]).toEqual(['r1', 'r2']);
  });
});
