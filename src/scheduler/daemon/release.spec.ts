import { describe, expect, it } from 'vitest';
import type { SchedulerMessage, TelemetryRecord, UnitOutcome } from '../contract/index.js';
import { harness, type TestClient } from './testing.js';

const passed: UnitOutcome = { state: 'passed', exitCode: 0, durationMs: 1 };

type Queued = Extract<SchedulerMessage, { type: 'queued' }>;
type Status = Extract<SchedulerMessage, { type: 'status' }>;

function lastQueued(c: TestClient): Queued | undefined {
  return c.sent.filter((m): m is Queued => m.type === 'queued').at(-1);
}

function statusOf(c: TestClient): Status['status'] {
  c.send({ type: 'status' });
  const answer = c.sent.at(-1) as Status;
  return answer.status;
}

function fileRecord(): TelemetryRecord {
  return {
    type: 'file',
    runner: 'vitest',
    project: 'p',
    file: 'a.spec.ts',
    durationMs: 5,
    tests: 1,
    failed: 0,
    retried: 0
  };
}

describe('ending a grant on release', () => {
  it('ends a released grant: telemetry, file, release record, history, answer', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    const grant = a.grants()[0]!;
    const file = fileRecord();
    h.telemetry.set(grant.telemetryPath, [file]);
    const outcome = { state: 'passed', exitCode: 0, durationMs: 1234 } as const;
    a.send({ type: 'release', grantId: 'g1', outcome });
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: false });
    expect(h.log.records.filter((r) => r.type !== 'decision').slice(-2)).toEqual([
      { v: 1, at: 1_000_000, type: 'telemetry', grantId: 'g1', records: [file] },
      {
        v: 1,
        at: 1_000_000,
        type: 'release',
        grantId: 'g1',
        outcome,
        coRan: false,
        coRanWith: [],
        peakFootprintBytes: null,
        peakRssBytes: null,
        cpuMs: null,
        peakCores: null
      }
    ]);
    expect(h.removed).toEqual([grant.telemetryPath]);
    expect(h.history.observed.map((r) => r.type)).toEqual(['grant', 'release']);
  });

  it('says coRan for grants that overlapped, in both directions', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0);
    b.want(rb, 0);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    b.send({ type: 'release', grantId: 'g2', outcome: passed });
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: true });
    expect(b.sent.at(-1)).toEqual({ type: 'released', grantId: 'g2', coRan: true });
    expect(h.records('release').map((r) => r.coRanWith)).toEqual([
      [{ repo: 'r', label: 'u2', variant: '' }],
      [{ repo: 'r', label: 'u1', variant: '' }]
    ]);
  });

  it('says coRan false for grants that did not overlap', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue([{}, {}]);
    a.want(ra, 0);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    a.want(ra, 1);
    a.send({ type: 'release', grantId: 'g2', outcome: passed });
    expect(a.sent.filter((m) => m.type === 'released')).toEqual([
      { type: 'released', grantId: 'g1', coRan: false },
      { type: 'released', grantId: 'g2', coRan: false }
    ]);
  });

  it('logs no telemetry record for an empty or missing file', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    const path = a.grants()[0]!.telemetryPath;
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(h.records('telemetry')).toEqual([]);
    expect(h.removed).toEqual([path]);

    const b = h.client();
    b.hello();
    const rb = b.enqueue();
    b.want(rb, 0);
    const second = b.grants()[0]!;
    h.telemetry.set(second.telemetryPath, []);
    b.send({ type: 'release', grantId: second.grantId, outcome: passed });
    expect(h.records('telemetry')).toEqual([]);
    expect(h.removed).toEqual([path, second.telemetryPath]);
  });

  it('admits the next unit when a grant ends', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0, { exclusive: true });
    b.want(rb, 0);
    expect(b.grants()).toEqual([]);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(b.grants().map((g) => g.requestId)).toEqual([rb]);
  });

  it('keeps a request after its last unit is released and grants its rerun', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    a.send({
      type: 'release',
      grantId: 'g1',
      outcome: { state: 'failed', exitCode: 1, durationMs: 1 }
    });
    a.want(ra, 0, { attempt: 2, exclusive: true });
    expect(a.sent.some((m) => m.type === 'error')).toBe(false);
    expect(a.grants().map((g) => [g.grantId, g.attempt])).toEqual([
      ['g1', 1],
      ['g2', 2]
    ]);
  });

  it('keeps the grant of a cancelled request until it is released', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    a.send({ type: 'cancel', requestId: ra });
    expect(statusOf(a).running.map((r) => r.grantId)).toEqual(['g1']);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: false });
    expect(statusOf(a).running).toEqual([]);
  });

  it("answers a started and a release that name another connection's grant with unknown-grant", () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    const before = a.sent.length;
    b.send({ type: 'started', grantId: 'g1', rootPid: 4242, pgid: null });
    b.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(b.sent.slice(-2)).toEqual([
      expect.objectContaining({ type: 'error', code: 'unknown-grant' }),
      expect.objectContaining({ type: 'error', code: 'unknown-grant' })
    ]);
    expect(a.sent).toHaveLength(before);
    expect(h.records('release')).toEqual([]);
    expect(h.removed).toEqual([]);
    expect(statusOf(a).running.map((r) => r.grantId)).toEqual(['g1']);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: false });
    // The tree root is private to the core; whether it was kept shows in Task 5's sampling tests.
  });

  it('answers a release for an unknown grant with unknown-grant', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    a.send({ type: 'release', grantId: 'nope', outcome: passed });
    expect(a.sent.at(-1)).toMatchObject({ type: 'error', code: 'unknown-grant' });
  });
});

describe('ending the grants of a closed connection', () => {
  it('ends them as abandoned, after the cancel record', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    await h.advance(3000);
    a.drop();
    expect(h.records('release').map((r) => r.outcome)).toEqual([
      { state: 'abandoned', exitCode: null, durationMs: 3000 }
    ]);
    const types = h.log.records.map((r) => r.type);
    const cancel = h.records('cancel');
    expect(cancel).toEqual([expect.objectContaining({ requestId: ra, cause: 'disconnect' })]);
    expect(types.indexOf('cancel')).toBeLessThan(types.indexOf('release'));
  });

  it('keeps a holder-pid grant when its connection closes', () => {
    const h = harness();
    h.alive.add(777);
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    a.want(ra, 0, { holderPid: 777 });
    a.drop();
    expect(h.records('release')).toEqual([]);
    expect(statusOf(b).running.map((r) => r.grantId)).toEqual(['g1']);
  });

  it('does not let another connection release a holder-pid grant whose connection has closed', () => {
    const h = harness();
    h.alive.add(777);
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    a.want(ra, 0, { holderPid: 777 });
    a.drop();
    b.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(b.sent.at(-1)).toMatchObject({ type: 'error', code: 'unknown-grant' });
    expect(h.records('release')).toEqual([]);
    expect(statusOf(b).running.map((r) => r.grantId)).toEqual(['g1']);
  });

  it('removes a finished request on close without a cancel record', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    a.drop();
    expect(h.records('cancel')).toEqual([]);
    expect(h.core.idleSince()).not.toBeNull();
  });

  it('logs a disconnect cancel for a request that is not finished', () => {
    const h = harness();
    const c1 = h.client();
    c1.hello();
    const c2 = h.client();
    c2.hello();
    const c3 = h.client();
    c3.hello();
    // Only unit 0 of two is released.
    const r1 = c1.enqueue([{}, {}]);
    c1.want(r1, 0);
    c1.send({ type: 'release', grantId: 'g1', outcome: passed });
    // Its last unit is released, then it wants again while another client holds the machine.
    const r2 = c2.enqueue();
    c2.want(r2, 0);
    c2.send({ type: 'release', grantId: 'g2', outcome: passed });
    const r3 = c3.enqueue();
    c3.want(r3, 0, { exclusive: true });
    c2.want(r2, 0);
    expect(c2.grants()).toHaveLength(1);

    c1.drop();
    c2.drop();
    c3.drop();
    expect(h.records('cancel').map((c) => [c.requestId, c.cause])).toEqual([
      [r1, 'disconnect'],
      [r2, 'disconnect'],
      [r3, 'disconnect']
    ]);
  });
});

describe('exclusive grants and reruns across a release', () => {
  it('grants an exclusive first attempt once nothing is held', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0);
    b.want(rb, 0, { exclusive: true, attempt: 1 });
    expect(b.grants()).toEqual([]);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(b.grants().map((g) => g.requestId)).toEqual([rb]);
    expect(h.records('grant').at(-1)).toMatchObject({ requestId: rb, exclusive: true });
  });

  it('a rerun drains the running set, then runs alone', () => {
    const h = harness();
    const [a, b, c, d] = [h.client(), h.client(), h.client(), h.client()] as [
      TestClient,
      TestClient,
      TestClient,
      TestClient
    ];
    for (const x of [a, b, c, d]) x.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    const rc = c.enqueue();
    const rd = d.enqueue();
    a.want(ra, 0);
    b.want(rb, 0);
    c.want(rc, 0, { attempt: 2, exclusive: true });
    d.want(rd, 0);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(lastQueued(c)?.reason).toEqual({ kind: 'exclusive', role: 'self', running: 1 });
    expect(c.grants()).toEqual([]);
    expect(d.grants()).toEqual([]);
    b.send({ type: 'release', grantId: 'g2', outcome: passed });
    expect(c.grants().map((g) => g.requestId)).toEqual([rc]);
    expect(d.grants()).toEqual([]);
    c.send({ type: 'release', grantId: 'g3', outcome: passed });
    expect(d.grants().map((g) => g.requestId)).toEqual([rd]);
  });
});

describe('failures while ending a grant', () => {
  it('reports a telemetry read that throws and ends the grant as if the file were empty', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    h.telemetry.set(a.grants()[0]!.telemetryPath, new Error('EIO'));
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(h.errors).toHaveLength(1);
    expect(h.records('telemetry')).toEqual([]);
    expect(h.records('release')).toHaveLength(1);
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: false });
  });

  it('reports a removeFile that throws and still answers', () => {
    const h = harness({
      removeFile: () => {
        throw new Error('EACCES');
      }
    });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(h.errors).toHaveLength(1);
    expect(h.records('telemetry')).toEqual([]);
    expect(h.records('release')).toHaveLength(1);
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: false });
  });

  it('still answers released when the log throws on the release record', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0, { exclusive: true });
    b.want(rb, 0);
    const append = h.log.append.bind(h.log);
    h.log.append = (record) => {
      if (record.type === 'release') throw new Error('disk full');
      append(record);
    };
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: false });
    expect(h.errors.length).toBeGreaterThan(0);
    expect(b.grants().map((g) => g.requestId)).toEqual([rb]);
  });

  it('still answers released when the history throws', () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello();
    const ra = a.enqueue();
    const rb = b.enqueue();
    a.want(ra, 0, { exclusive: true });
    b.want(rb, 0);
    h.history.observe = () => {
      throw new Error('history broke');
    };
    a.send({ type: 'release', grantId: 'g1', outcome: passed });
    expect(a.sent.at(-1)).toEqual({ type: 'released', grantId: 'g1', coRan: false });
    expect(h.errors.length).toBeGreaterThan(0);
    expect(b.grants().map((g) => g.requestId)).toEqual([rb]);
  });
});
