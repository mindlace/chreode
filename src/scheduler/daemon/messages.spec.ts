import { describe, expect, it } from 'vitest';
import { PROTOCOL, type SchedulerMessage } from '../contract/index.js';
import { harness } from './testing.js';

function lastStatus(sent: SchedulerMessage[]) {
  const m = sent.at(-1);
  if (m?.type !== 'status') throw new Error(`expected status, got ${JSON.stringify(m)}`);
  return m.status;
}

describe('core messages', () => {
  it('answers a message before hello with a protocol error', () => {
    const h = harness();
    const c = h.client();
    c.send({ type: 'status' });
    expect(c.sent).toEqual([{ type: 'error', code: 'protocol', message: expect.any(String) }]);
    expect(c.closed).toBe(false);
  });

  it('answers a malformed message before hello with a protocol error', () => {
    const h = harness();
    const c = h.client();
    const bad: unknown[] = [
      null,
      'x',
      { type: 'nope' },
      {
        type: 'want',
        requestId: 'r1',
        unitIndex: '0',
        attempt: 1,
        exclusive: false,
        holderPid: null
      }
    ];
    for (const message of bad) {
      c.take();
      c.send(message);
      expect(c.sent).toEqual([{ type: 'error', code: 'protocol', message: expect.any(String) }]);
    }
    expect(c.closed).toBe(false);
    expect(h.log.records).toEqual([]);
  });

  it('answers a wrongly shaped hello at or below PROTOCOL with bad-message', () => {
    const h = harness();
    const c = h.client();
    c.send({ type: 'hello', protocol: PROTOCOL, chreodeVersion: 'test' });
    expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    expect(c.closed).toBe(false);
  });

  it('rejects non-positive holder and root pids', () => {
    const h = harness({ ready: false });
    const c = h.client();
    c.hello();
    const id = c.enqueue();
    for (const holderPid of [0, -5]) {
      c.take();
      c.want(id, 0, { holderPid });
      expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    }
    for (const [rootPid, pgid] of [
      [0, null],
      [-1, null],
      [5, 0],
      [5, -2]
    ]) {
      c.take();
      c.send({ type: 'started', grantId: 'g1', rootPid, pgid });
      expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    }
  });

  it('welcomes a hello', () => {
    const h = harness();
    const c = h.client();
    c.hello(4242);
    expect(c.sent).toEqual([
      {
        type: 'welcome',
        protocol: PROTOCOL,
        chreodeVersion: '0.0.0-test',
        schedulerPid: process.pid
      }
    ]);
  });

  it('retires on a hello with a higher protocol, and refuses every later hello', () => {
    const h = harness();
    // A request keeps the retiring core from stopping, so it can still answer the later hello.
    const holder = h.client();
    holder.hello();
    holder.enqueue();
    const newer = h.client();
    newer.send({ type: 'hello', protocol: PROTOCOL + 1, chreodeVersion: '9', pid: 1 });
    expect(newer.sent).toEqual([{ type: 'retiring' }]);
    expect(newer.closed).toBe(true);
    const later = h.client();
    later.hello();
    expect(later.sent).toEqual([{ type: 'retiring' }]);
    expect(later.closed).toBe(true);
  });

  it('ignores the holds an older client sends', () => {
    const h = harness();
    const c = h.client();
    c.send({ type: 'hello', protocol: 1, chreodeVersion: '0.6.0', pid: 7 });
    const old = { command: 'cmd', holds: ['port:4173'] };
    const id = c.enqueue([old]);
    c.want(id, 0);
    expect(c.sent.map((m) => m.type)).toEqual(['welcome', 'grant']);
  });

  it('logs an enqueue with the client pid', () => {
    const h = harness();
    const c = h.client();
    c.hello(4242);
    const id = c.enqueue();
    expect(h.records('enqueue')).toEqual([
      {
        v: 1,
        at: 1_000_000,
        type: 'enqueue',
        request: expect.objectContaining({ requestId: id }),
        clientPid: 4242
      }
    ]);
  });

  it('rejects an enqueue whose request id is known', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    const id = c.enqueue();
    c.take();
    c.enqueue(undefined, { requestId: id });
    expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    expect(h.records('enqueue')).toHaveLength(1);
  });

  it('rejects a want for an unknown request', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    c.take();
    c.want('nope');
    expect(c.sent).toEqual([
      { type: 'error', code: 'unknown-request', message: expect.any(String) }
    ]);
    expect(h.log.records).toEqual([]);
  });

  it('rejects a want while the request has a pending want', () => {
    const h = harness({ ready: false });
    const c = h.client();
    c.hello();
    const id = c.enqueue();
    c.want(id);
    c.take();
    const logged = h.log.records.length;
    c.want(id);
    expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    expect(h.log.records).toHaveLength(logged);
  });

  it('rejects a want whose index is outside the request', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    const id = c.enqueue();
    for (const index of [-1, 1, 0.5]) {
      c.take();
      c.want(id, index);
      expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    }
  });

  it('accepts a first want for any index', () => {
    const h = harness({ ready: false });
    const c = h.client();
    c.hello();
    const id = c.enqueue([{}, {}, {}]);
    c.take();
    c.want(id, 2);
    expect(c.sent).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('rejects started and release for an unknown grant', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    c.take();
    c.send({ type: 'started', grantId: 'zz', rootPid: 1, pgid: null });
    c.send({
      type: 'release',
      grantId: 'zz',
      outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
    });
    const unknown = { type: 'error', code: 'unknown-grant', message: expect.any(String) };
    expect(c.sent).toEqual([unknown, unknown]);
    expect(h.log.records).toEqual([]);
  });

  it('removes a cancelled request and logs the cancel with cause client', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    const id = c.enqueue();
    c.send({ type: 'cancel', requestId: id });
    expect(h.records('cancel')).toEqual([
      { v: 1, at: 1_000_000, type: 'cancel', requestId: id, cause: 'client' }
    ]);
    c.take();
    c.want(id);
    expect(c.sent).toEqual([
      { type: 'error', code: 'unknown-request', message: expect.any(String) }
    ]);
  });

  it('removes the requests of a closed connection and logs each cancel with cause disconnect', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    const a = c.enqueue();
    const b = c.enqueue();
    c.drop();
    expect(h.records('cancel').map((r) => [r.requestId, r.cause])).toEqual([
      [a, 'disconnect'],
      [b, 'disconnect']
    ]);
    const other = h.client();
    other.hello();
    other.send({ type: 'status' });
    expect(lastStatus(other.sent).waiting).toEqual([]);
  });

  it('reports the idle time from creation until a connection arrives, and again after it goes', () => {
    const h = harness();
    expect(h.core.idleSince()).toBe(1_000_000);
    const c = h.client();
    expect(h.core.idleSince()).toBeNull();
    c.drop();
    expect(h.core.idleSince()).toBe(1_000_000);
  });

  it('answers status with waiting units in arrival order', () => {
    const h = harness({ ready: false });
    const a = h.client();
    const b = h.client();
    a.hello();
    b.hello();
    const first = a.enqueue([{}], { origin: 'check', jobId: 'j1' });
    const second = b.enqueue([{}], { origin: 'signoff' });
    a.want(first);
    b.want(second);
    a.take();
    a.send({ type: 'status' });
    const status = lastStatus(a.sent);
    expect(status).toMatchObject({
      schedulerPid: process.pid,
      chreodeVersion: '0.0.0-test',
      policy: 'fake',
      braked: [],
      sample: null,
      running: []
    });
    expect(status.waiting).toEqual([
      {
        requestId: first,
        unit: expect.objectContaining({ command: 'cmd' }),
        origin: 'check',
        jobId: 'j1',
        enqueuedAt: 1_000_000,
        reason: { kind: 'ahead', units: 0 }
      },
      {
        requestId: second,
        unit: expect.objectContaining({ command: 'cmd' }),
        origin: 'signoff',
        jobId: null,
        enqueuedAt: 1_000_000,
        reason: { kind: 'ahead', units: 1 }
      }
    ]);
    expect(a.sent.some((m) => m.type === 'queued')).toBe(false);
    expect(b.sent.some((m) => m.type === 'queued')).toBe(false);
  });

  it('answers a wrongly shaped message with bad-message and changes nothing', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    const bad: unknown[] = [
      null,
      'x',
      { type: 'nope' },
      { type: 'enqueue', request: { requestId: 'r', origin: 'run', jobId: null, units: [] } },
      {
        type: 'enqueue',
        request: {
          requestId: 'r',
          origin: 'run',
          jobId: null,
          worktree: null,
          units: [
            { key: { repo: 'r', label: 'u', variant: '' }, cwd: '/', command: 'c', holds: [] }
          ]
        }
      },
      {
        type: 'want',
        requestId: 'r1',
        unitIndex: '0',
        attempt: 1,
        exclusive: false,
        holderPid: null
      }
    ];
    for (const message of bad) {
      c.take();
      c.send(message);
      expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    }
    expect(c.closed).toBe(false);
    expect(h.log.records).toEqual([]);
    c.take();
    c.send({ type: 'status' });
    expect(lastStatus(c.sent).waiting).toEqual([]);
  });

  it('reports a handler exception and keeps serving', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    const append = h.log.append.bind(h.log);
    let thrown = false;
    h.log.append = (record) => {
      if (record.type === 'enqueue' && !thrown) {
        thrown = true;
        throw new Error('disk full');
      }
      append(record);
    };
    c.take();
    c.enqueue();
    expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toContain('disk full');
    c.take();
    c.send({ type: 'status' });
    expect(lastStatus(c.sent).waiting).toEqual([]);
  });

  it('removes every request of a closed connection when a cancel record fails to log', () => {
    const h = harness();
    const c = h.client();
    c.hello();
    c.enqueue();
    c.enqueue();
    const append = h.log.append.bind(h.log);
    let thrown = false;
    h.log.append = (record) => {
      if (record.type === 'cancel' && !thrown) {
        thrown = true;
        throw new Error('disk full');
      }
      append(record);
    };
    c.drop();
    expect(h.errors).toHaveLength(1);
    expect(h.records('cancel')).toHaveLength(1);
    const other = h.client();
    other.hello();
    other.send({ type: 'status' });
    expect(lastStatus(other.sent).waiting).toEqual([]);
    c.take();
    other.take();
    other.enqueue(undefined, { requestId: 'r1' });
    expect(other.sent).toEqual([]);
  });

  it('reports a send that throws and carries on', () => {
    const h = harness();
    h.core
      .connect({
        send: () => {
          throw new Error('socket gone');
        },
        close: () => {}
      })
      .receive({ type: 'hello', protocol: PROTOCOL, chreodeVersion: 'x', pid: 7 });
    expect(h.errors).toHaveLength(1);
    const next = h.client();
    next.hello();
    expect(next.sent).toEqual([expect.objectContaining({ type: 'welcome' })]);
  });

  it("answers a want and a cancel that name another connection's request with unknown-request", () => {
    const h = harness({ ready: false });
    const owner = h.client();
    owner.hello();
    const other = h.client();
    other.hello();
    const r = owner.enqueue();
    owner.want(r, 0);
    owner.take();
    other.take();
    other.want(r, 0);
    other.send({ type: 'cancel', requestId: r });
    expect(other.sent).toEqual([
      { type: 'error', code: 'unknown-request', message: expect.any(String) },
      { type: 'error', code: 'unknown-request', message: expect.any(String) }
    ]);
    expect(owner.sent).toEqual([]);
    owner.send({ type: 'status' });
    expect(lastStatus(owner.sent).waiting).toHaveLength(1);
  });

  it('answers a want with attempt 3 with bad-message and leaves no pending want', () => {
    const h = harness({ ready: false });
    const c = h.client();
    c.hello();
    const r = c.enqueue();
    c.take();
    c.send({
      type: 'want',
      requestId: r,
      unitIndex: 0,
      attempt: 3,
      exclusive: false,
      holderPid: null
    });
    expect(c.sent).toEqual([{ type: 'error', code: 'bad-message', message: expect.any(String) }]);
    c.send({ type: 'status' });
    expect(lastStatus(c.sent).waiting).toEqual([]);
  });
});
