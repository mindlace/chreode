import { describe, expect, it } from 'vitest';
import type { LogRecord, UnitOutcome } from '../contract/index.js';
import { buildReport, formatReport, type Report } from './report.js';

const H = 3_600_000;
const MIB = 1024 * 1024;

type Grant = Extract<LogRecord, { type: 'grant' }>;
type Release = Extract<LogRecord, { type: 'release' }>;

const key = (label = 'unit', variant = '', repo = 'o/r') => ({ repo, label, variant });

function grant(
  at: number,
  id: string,
  k = key(),
  o: { attempt?: number; waitMs?: number } = {}
): Grant {
  return {
    v: 1,
    at,
    type: 'grant',
    grantId: id,
    requestId: 'r',
    unitIndex: 0,
    attempt: o.attempt ?? 1,
    exclusive: false,
    unit: { key: k, cwd: '/w', command: 'x' },
    origin: 'run',
    waitMs: o.waitMs ?? 0,
    alongside: []
  };
}

function release(
  at: number,
  id: string,
  o: {
    state?: UnitOutcome['state'];
    durationMs?: number;
    coRan?: boolean;
    footprint?: number | null;
    rss?: number | null;
    peakCores?: number | null;
  } = {}
): Release {
  return {
    v: 1,
    at,
    type: 'release',
    grantId: id,
    outcome: { state: o.state ?? 'passed', exitCode: null, durationMs: o.durationMs ?? 10_000 },
    coRan: o.coRan ?? false,
    coRanWith: [],
    peakFootprintBytes: o.footprint === undefined ? 100 * MIB : o.footprint,
    peakRssBytes: o.rss === undefined ? null : o.rss,
    cpuMs: null,
    ...(o.peakCores === undefined ? {} : { peakCores: o.peakCores })
  };
}

function decision(at: number, braked: string[]): LogRecord {
  return {
    v: 1,
    at,
    type: 'decision',
    input: {} as never,
    decision: { admit: null, braked, reasons: {}, recheckInMs: 0 }
  };
}

function telemetry(at: number, id: string, files: number, failures = 0): LogRecord {
  const records: Extract<LogRecord, { type: 'telemetry' }>['records'] = [];
  for (let i = 0; i < files; i++) {
    records.push({
      type: 'file',
      runner: 'vitest',
      project: 'p',
      file: `f${i}.ts`,
      durationMs: 1,
      tests: 1,
      failed: 0,
      retried: 0
    });
  }
  for (let i = 0; i < failures; i++) {
    records.push({ type: 'failure', event: {} as never });
  }
  return { v: 1, at, type: 'telemetry', grantId: id, records };
}

const stop = (at: number): LogRecord => ({ v: 1, at, type: 'scheduler-stop', reason: 'idle' });
const start = (at: number, cores = 10): LogRecord => ({
  v: 1,
  at,
  type: 'scheduler-start',
  schedulerPid: 1,
  chreodeVersion: '0',
  policy: 'p',
  policyVersion: 1,
  params: {},
  machine: { platform: 'darwin', cores, totalMemBytes: 0 }
});
/** A sample record; without `busyCores` it is what 0.4.x wrote. */
const sample = (at: number, busyCores?: number | null): LogRecord => ({
  v: 1,
  at,
  type: 'sample',
  sample: (busyCores === undefined ? {} : { busyCores }) as never,
  trees: []
});
const forced = (at: number, unitId: string): LogRecord => ({
  v: 1,
  at,
  type: 'forced',
  unitId,
  rule: 'empty-machine'
});

/** A grant and its release, `held` ms apart. */
function pair(at: number, id: string, held: number, o: Parameters<typeof release>[2] = {}) {
  return [grant(at, id), release(at + held, id, o)];
}

describe('buildReport', () => {
  it('from, to and wallHours span the records', () => {
    const r = buildReport([decision(0, []), decision(2 * H, [])]);
    expect(r).toMatchObject({ from: 0, to: 2 * H, wallHours: 2 });
  });

  it('busyHours is the union of overlapping grants', () => {
    const r = buildReport([
      grant(0, 'g1'),
      grant(H, 'g2'),
      release(2 * H, 'g1'),
      release(3 * H, 'g2'),
      grant(5 * H, 'g3'),
      release(6 * H, 'g3')
    ]);
    expect(r.busyHours).toBe(4);
  });

  it('an unreleased grant is busy until the scheduler stops', () => {
    expect(buildReport([grant(0, 'g1'), stop(H), decision(3 * H, [])]).busyHours).toBe(1);
    expect(buildReport([grant(0, 'g1'), decision(3 * H, [])]).busyHours).toBe(3);
  });

  it('an unreleased grant is busy until the scheduler starts again', () => {
    expect(buildReport([grant(0, 'g1'), start(H), decision(3 * H, [])]).busyHours).toBe(1);
  });

  it('a release after a scheduler stop counts the unit but adds no busy time', () => {
    const r = buildReport([grant(0, 'g1'), stop(H), release(2 * H, 'g1')]);
    expect(r).toMatchObject({ busyHours: 1, units: 1 });
  });

  it('units counts sample releases and rates divide by busy hours', () => {
    const states: UnitOutcome['state'][] = [
      'passed',
      'failed',
      'timed-out',
      'exited',
      'abandoned',
      'interrupted'
    ];
    const records: LogRecord[] = [grant(0, 'a'), grant(0, 'b'), grant(0, 'c')];
    records.push(grant(0, 'd'), grant(0, 'e'), grant(0, 'f'));
    states.forEach((state, i) => records.push(release(2 * H, 'abcdef'[i]!, { state })));
    const r = buildReport(records);
    expect(r).toMatchObject({ busyHours: 2, units: 4, unitsPerBusyHour: 2, abandoned: 1 });
  });

  it('testFiles counts file records inside telemetry records', () => {
    const r = buildReport([telemetry(0, 'a', 3, 1), telemetry(1, 'b', 2)]);
    expect(r.testFiles).toBe(5);
  });

  it('rates are null with no busy time', () => {
    const r = buildReport([decision(0, [])]);
    expect(r).toMatchObject({
      busyHours: 0,
      unitsPerBusyHour: null,
      testFilesPerBusyHour: null
    });
  });

  it('testFilesPerBusyHour divides by busy hours', () => {
    const r = buildReport([grant(0, 'a'), telemetry(H, 'a', 4), release(2 * H, 'a')]);
    expect(r.testFilesPerBusyHour).toBe(2);
  });

  it('medianWaitMs is over grant records', () => {
    const waits = [1000, 5000, 3000].map((waitMs, i) => grant(i, `g${i}`, key(), { waitMs }));
    expect(buildReport(waits).medianWaitMs).toBe(3000);
    expect(buildReport([decision(0, [])]).medianWaitMs).toBeNull();
  });

  describe('medianSlowdown', () => {
    const k = key();
    const passes = (rows: [string, number, boolean, ReturnType<typeof key>?][]): LogRecord[] =>
      rows.flatMap(([id, durationMs, coRan, kk], i) => [
        grant(i * 2, id, kk ?? k),
        release(i * 2 + 1, id, { durationMs, coRan })
      ]);

    it('compares co-run passes with the solo median of the key', () => {
      const r = buildReport(
        passes([
          ['s1', 1000, false],
          ['s2', 3000, false],
          ['c1', 3000, true],
          ['c2', 5000, true]
        ])
      );
      expect(r.medianSlowdown).toBe(2);
    });

    it('leaves out a key with no solo run, and a co-run failure', () => {
      const other = key('other');
      expect(buildReport(passes([['c', 3000, true, other]])).medianSlowdown).toBeNull();
      const r = buildReport([
        ...passes([['s', 1000, false]]),
        grant(10, 'f', k),
        release(11, 'f', { state: 'failed', durationMs: 9000, coRan: true })
      ]);
      expect(r.medianSlowdown).toBeNull();
    });

    it('leaves out a key whose solo median is zero', () => {
      const r = buildReport(
        passes([
          ['s', 0, false],
          ['c', 1000, true]
        ])
      );
      expect(r.medianSlowdown).toBeNull();
    });

    it('takes the solo median from a History, which keeps ten samples', () => {
      const rows: [string, number, boolean][] = [];
      for (let i = 0; i < 9; i++) rows.push([`e${i}`, 100_000, false]);
      for (let i = 0; i < 9; i++) rows.push([`s${i}`, 1000, false]);
      rows.push(['co', 2000, true]);
      expect(buildReport(passes(rows)).medianSlowdown).toBe(2);
    });

    it('does not fall back to another variant', () => {
      const r = buildReport(
        passes([
          ['s', 1000, false, key('unit', 'aaa')],
          ['c', 2000, true, key('unit', 'bbb')]
        ])
      );
      expect(r.medianSlowdown).toBeNull();
    });
  });

  it('counts a stopped step once, whichever attempt was stopped, and the steps it is one of', () => {
    const step = (at: number, id: string, requestId: string, attempt = 1): LogRecord => ({
      ...grant(at, id, key(), { attempt }),
      requestId,
      origin: 'check'
    });
    const r = buildReport([
      step(0, 'a', 'r1'),
      release(1, 'a', { state: 'requeued' }),
      step(2, 'b', 'r1'),
      release(3, 'b', { state: 'failed' }),
      step(4, 'c', 'r2', 2),
      release(5, 'c', { state: 'requeued' }),
      step(6, 'd', 'r2', 2),
      release(7, 'd'),
      ...pair(8, 'e', 1)
    ]);
    expect(r).toMatchObject({ requeued: 2, steps: 2, units: 3, reruns: 1, rerunsPassed: 1 });
  });

  it('reruns counts attempt 2 grants and those that passed', () => {
    const r = buildReport([
      grant(0, 'a', key(), { attempt: 2 }),
      grant(0, 'b', key(), { attempt: 2 }),
      grant(0, 'c', key(), { attempt: 2 }),
      grant(0, 'd'),
      release(1, 'a', { state: 'passed' }),
      release(1, 'b', { state: 'failed' }),
      release(1, 'd', { state: 'passed' })
    ]);
    expect(r).toMatchObject({ reruns: 3, rerunsPassed: 1 });
  });

  it('forced counts forced records', () => {
    expect(buildReport([forced(0, 'u1'), forced(1, 'u2')]).forced).toBe(2);
  });

  it('brakedMs runs from a braked decision to the next decision', () => {
    const r = buildReport([
      decision(0, ['swap']),
      decision(4000, ['swap', 'kernel-cpu']),
      decision(5000, []),
      decision(9000, ['swap'])
    ]);
    expect(r.brakedMs).toEqual({ swap: 5000, 'kernel-cpu': 1000 });
  });

  it('a scheduler-stop ends a braked interval', () => {
    const r = buildReport([decision(0, ['swap']), stop(1000), start(H), decision(H + 1, [])]);
    expect(r.brakedMs).toEqual({ swap: 1000 });
  });

  it('a scheduler-start ends the braked interval of a scheduler that left no stop', () => {
    const r = buildReport([decision(0, ['swap', 'kernel-cpu']), start(2000), decision(H, [])]);
    expect(r.brakedMs).toEqual({ swap: 2000, 'kernel-cpu': 2000 });
  });

  it('the last braked decision is counted to the last record', () => {
    const r = buildReport([decision(0, ['swap']), forced(3000, 'u1')]);
    expect(r.brakedMs).toEqual({ swap: 3000 });
  });

  it('a last braked decision that is itself the last record adds nothing', () => {
    expect(buildReport([decision(0, ['swap'])]).brakedMs).toEqual({});
  });

  describe('byLabel', () => {
    it('groups by repo and label, ignoring the variant, largest first', () => {
      const runs: [string, string, string, number, number | null][] = [
        ['a', 'run', 'aaa', 1000, 10],
        ['b', 'run', 'bbb', 2000, 30],
        ['c', 'run', 'aaa', 6000, 20],
        ['d', 'unit', '', 5000, null]
      ];
      const records = runs.flatMap(([id, label, variant, durationMs, mib]) => [
        grant(0, id, key(label, variant)),
        release(1, id, {
          durationMs,
          footprint: mib === null ? null : mib * MIB,
          rss: null
        })
      ]);
      expect(buildReport(records).byLabel).toEqual([
        {
          repo: 'o/r',
          label: 'run',
          runs: 3,
          medianDurationMs: 2000,
          peakBytes: 30 * MIB,
          peakCores: null
        },
        {
          repo: 'o/r',
          label: 'unit',
          runs: 1,
          medianDurationMs: 5000,
          peakBytes: null,
          peakCores: null
        }
      ]);
    });

    it('breaks ties in runs by repo, then label', () => {
      const ks = [key('b', '', 'o/r'), key('a', '', 'o/r'), key('z', '', 'a/r')];
      const records = ks.flatMap((k, i) => [grant(0, `g${i}`, k), release(1, `g${i}`)]);
      expect(buildReport(records).byLabel.map((g) => `${g.repo} ${g.label}`)).toEqual([
        'a/r z',
        'o/r a',
        'o/r b'
      ]);
    });

    it('breaks a tie by code unit, not by locale', () => {
      const records = ['a', 'B'].flatMap((label, i) => [
        grant(0, `g${i}`, key(label)),
        release(1, `g${i}`)
      ]);
      expect(buildReport(records).byLabel.map((g) => g.label)).toEqual(['B', 'a']);
    });

    it('takes the median duration over all runs, whatever their outcome', () => {
      const r = buildReport([
        grant(0, 'a'),
        release(1, 'a', { durationMs: 1000 }),
        grant(0, 'b'),
        release(1, 'b', { state: 'failed', durationMs: 9000 })
      ]);
      expect(r.byLabel).toMatchObject([{ runs: 2, medianDurationMs: 5000 }]);
    });

    it('gives a short unsampled run 256 MiB', () => {
      const r = buildReport([
        grant(0, 'a'),
        release(1, 'a', { footprint: null, rss: null, durationMs: 3999 })
      ]);
      expect(r.byLabel[0]?.peakBytes).toBe(256 * MIB);
    });
  });

  describe('busyCores', () => {
    it('gives the median and the nearest-rank p95 of every measured sample', () => {
      // 1 to 20 in no order: the median is 10.5 and the value at rank 19 is 19.
      const values = Array.from({ length: 20 }, (_, i) => ((i * 7) % 20) + 1);
      const r = buildReport([start(0, 100), ...values.map((v, i) => sample(i + 1, v))]);
      expect(r.busyCores).toEqual({ median: 10.5, p95: 19, overShare: 0 });
    });

    it('counts the samples above 80% of the cores of the latest start before each', () => {
      const r = buildReport([
        start(0, 10),
        sample(1, 8),
        sample(2, 9),
        start(3, 20),
        sample(4, 9),
        sample(5, 17)
      ]);
      expect(r.busyCores?.overShare).toBe(0.5);
    });

    const decisionOn = (at: number, cores: number): LogRecord => ({
      v: 1,
      at,
      type: 'decision',
      input: { machine: { platform: 'darwin', cores, totalMemBytes: 0 } } as never,
      decision: { admit: null, braked: [], reasons: {}, recheckInMs: 0 }
    });

    it('takes the cores of a later decision for a period that starts mid-scheduler', () => {
      const r = buildReport([sample(0, 9), sample(1, 8), decisionOn(2, 10), sample(3, 7)]);
      expect(r.busyCores?.overShare).toBe(1 / 3);
    });

    it('takes the latest decision before a sample, not the first one after it', () => {
      const r = buildReport([decisionOn(0, 10), sample(1, 9), decisionOn(2, 20)]);
      expect(r.busyCores?.overShare).toBe(1);
    });

    it('has a null share when the period names no core count', () => {
      const r = buildReport([sample(0, 50), sample(1, 9)]);
      expect(r.busyCores).toEqual({ median: 29.5, p95: 50, overShare: null });
    });

    it('leaves out samples with no measure, and is null with none', () => {
      const unmeasured = [start(0), sample(1), sample(2, null)];
      expect(buildReport(unmeasured).busyCores).toBeNull();
      expect(buildReport([...unmeasured, sample(3, 4)]).busyCores).toEqual({
        median: 4,
        p95: 4,
        overShare: 0
      });
    });
  });

  describe('byLabel peakCores', () => {
    const runs = (peaks: (number | null | undefined)[]): LogRecord[] =>
      peaks.flatMap((peakCores, i) => [grant(0, `g${i}`), release(1, `g${i}`, { peakCores })]);

    it('is the median of the releases that carry a number', () => {
      const r = buildReport(runs([8, null, 2, undefined, 3]));
      expect(r.byLabel).toMatchObject([{ runs: 5, peakCores: 3 }]);
    });

    it('is null when no release carries one, even a short one', () => {
      expect(buildReport(runs([undefined, null])).byLabel[0]?.peakCores).toBeNull();
    });
  });

  describe('while work waits', () => {
    /** A decision that leaves each unit in `reasons` waiting; an admitted unit does not wait. */
    const waiting = (
      at: number,
      reasons: Record<string, string>,
      admit: string | null = null
    ): LogRecord => ({
      v: 1,
      at,
      type: 'decision',
      input: {
        waiting: [...Object.keys(reasons), ...(admit === null ? [] : [admit])].map((id) => ({ id }))
      } as never,
      decision: {
        admit,
        braked: [],
        reasons: Object.fromEntries(
          Object.entries(reasons).map(([id, kind]) => [id, { kind }])
        ) as never,
        recheckInMs: 0
      }
    });
    const using = (at: number, ...cores: (number | null | undefined)[]): LogRecord => ({
      v: 1,
      at,
      type: 'sample',
      sample: {} as never,
      trees: cores.map((c) => (c === undefined ? {} : { cores: c })) as never
    });

    it('coresWhileWaiting is the median of the trees added together, only while a unit waits', () => {
      const r = buildReport([
        using(0, 9),
        waiting(1, { a: 'no-room' }),
        using(2, 1, 2),
        using(3, 4),
        using(4),
        waiting(5, {}, 'a'),
        using(6, 9, 9)
      ]);
      expect(r.coresWhileWaiting).toBe(3);
    });

    it('coresWhileWaiting leaves out a sample with an unmeasured tree', () => {
      const r = buildReport([
        waiting(0, { a: 'no-room' }),
        using(1, 2),
        using(2, 8, null),
        using(3, undefined)
      ]);
      expect(r.coresWhileWaiting).toBe(2);
    });

    it('waitMsByReason counts each waiting unit until the next decision', () => {
      const r = buildReport([
        waiting(0, { a: 'no-room', b: 'ahead', c: 'ahead' }),
        using(500, 1),
        waiting(1000, { b: 'brake', c: 'ahead' }, 'a'),
        waiting(4000, {}),
        using(9000)
      ]);
      expect(r.waitMsByReason).toEqual({ 'no-room': 1000, ahead: 5000, brake: 3000 });
    });

    it.each([
      ['a stop', [stop(1000)]],
      ['the last record of a scheduler that left no stop', [using(1000, 1)]]
    ])('waiting ends at %s, not at the next start', (_, last) => {
      const r = buildReport([
        waiting(0, { a: 'no-room' }),
        ...last,
        start(H),
        using(H + 1, 9),
        waiting(H + 2, {})
      ]);
      expect(r.waitMsByReason).toEqual({ 'no-room': 1000 });
      expect(r.coresWhileWaiting).not.toBe(9);
    });

    it('a forced unit waits no longer', () => {
      const r = buildReport([waiting(0, { a: 'no-room' }), forced(1000, 'a'), using(2000, 5)]);
      expect(r).toMatchObject({ waitMsByReason: { 'no-room': 1000 }, coresWhileWaiting: null });
    });
  });

  describe('runs', () => {
    const enqueue = (
      at: number,
      requestId: string,
      jobId: string | null,
      origin: 'signoff' | 'check' | 'run' = 'signoff'
    ): LogRecord => ({
      v: 1,
      at,
      type: 'enqueue',
      request: { requestId, origin, jobId, units: [] },
      clientPid: 1
    });
    /** One step of a request: granted at `from`, released at `to`. */
    const step = (
      from: number,
      to: number,
      requestId: string,
      label: string,
      attempt = 1
    ): LogRecord[] => {
      const id = `${requestId}-${label}-${attempt}`;
      return [
        { ...grant(from, id, key(label), { attempt }), requestId },
        release(to, id, { durationMs: to - from })
      ];
    };

    it('gives the same figure for one request a job and one request a step', () => {
      const expected = { count: 1, medianMs: 60, medianLongestStepMs: 30 };
      const whole = [
        enqueue(0, 'r1', 'j'),
        ...step(10, 40, 'r1', 'unit'),
        ...step(40, 60, 'r1', 'lint')
      ];
      const split = [
        enqueue(0, 'r1', 'j'),
        enqueue(5, 'r2', 'j'),
        ...step(10, 40, 'r1', 'unit'),
        ...step(40, 60, 'r2', 'lint')
      ];
      expect(buildReport(whole).runs).toEqual(expected);
      expect(buildReport(split).runs).toEqual(expected);
    });

    it('counts a rerun in the run of its step, and not as a second step', () => {
      const one = [enqueue(0, 'r1', 'j'), ...step(0, 10, 'r1', 'unit')];
      const rerun = step(20, 50, 'r1', 'unit', 2);
      expect(buildReport([...one, ...rerun]).runs).toBeNull();
      expect(buildReport([...one, ...step(10, 20, 'r1', 'lint'), ...rerun]).runs).toEqual({
        count: 1,
        medianMs: 50,
        medianLongestStepMs: 30
      });
    });

    it('leaves out other origins, requests with no job, and a run with a step still held', () => {
      const two = (r: string): LogRecord[] => [...step(0, 1, r, 'unit'), ...step(1, 2, r, 'lint')];
      const r = buildReport([
        enqueue(0, 'r1', 'j1', 'run'),
        ...two('r1'),
        enqueue(0, 'r2', null),
        ...two('r2'),
        enqueue(0, 'r3', 'j3'),
        ...two('r3'),
        { ...grant(3, 'held', key('e2e')), requestId: 'r3' }
      ]);
      expect(r.runs).toBeNull();
    });
  });

  it('a log without the fields of the newer figures prints n/a', () => {
    const r = buildReport([
      { v: 1, at: 0, type: 'enqueue' } as never,
      decision(1, []),
      { v: 1, at: 2, type: 'sample', sample: {} } as never,
      grant(3, 'g'),
      release(4, 'g')
    ]);
    expect(r).toMatchObject({ coresWhileWaiting: null, waitMsByReason: {}, runs: null });
    const lines = formatReport(r).split('\n');
    expect(lines).toContain('cores in use while work waits n/a');
    expect(lines).toContain('waited n/a');
    expect(lines).toContain('runs n/a');
  });

  it('a release with no grant in the records is not counted', () => {
    const r = buildReport([release(0, 'orphan', { state: 'abandoned' })]);
    expect(r).toMatchObject({ units: 0, abandoned: 0, byLabel: [] });
  });

  it('no records', () => {
    const r = buildReport([]);
    expect(r).toEqual({
      from: 0,
      to: 0,
      wallHours: 0,
      busyHours: 0,
      units: 0,
      unitsPerBusyHour: null,
      testFiles: 0,
      testFilesPerBusyHour: null,
      medianWaitMs: null,
      medianSlowdown: null,
      reruns: 0,
      rerunsPassed: 0,
      forced: 0,
      abandoned: 0,
      requeued: 0,
      steps: 0,
      brakedMs: {},
      busyCores: null,
      cores: null,
      coresWhileWaiting: null,
      waitMsByReason: {},
      runs: null,
      byLabel: []
    });
  });

  it('accepts any iterable and reads it once', () => {
    function* once(): Iterable<LogRecord> {
      yield* pair(0, 'a', H);
    }
    expect(buildReport(once()).units).toBe(1);
  });
});

const SAMPLE: Report = {
  from: Date.parse('2026-11-21T12:00:00.000Z'),
  to: Date.parse('2026-11-28T12:00:00.000Z'),
  wallHours: 168,
  busyHours: 12.5,
  units: 340,
  unitsPerBusyHour: 27.2,
  testFiles: 5120,
  testFilesPerBusyHour: 409.6,
  medianWaitMs: 4000,
  medianSlowdown: 1.18,
  reruns: 6,
  rerunsPassed: 4,
  forced: 1,
  abandoned: 2,
  requeued: 3,
  steps: 410,
  brakedMs: { swap: 95_000, 'kernel-cpu': 12_000 },
  busyCores: { median: 5.24, p95: 11.75, overShare: 0.034 },
  cores: 15,
  coresWhileWaiting: 3.94,
  waitMsByReason: { ahead: 40_000, 'no-room': 95_000 },
  runs: { count: 12, medianMs: 610_000, medianLongestStepMs: 310_000 },
  byLabel: [
    {
      repo: 'o/r',
      label: 'unit',
      runs: 120,
      medianDurationMs: 42_000,
      peakBytes: 812 * MIB,
      peakCores: 6.1
    },
    {
      repo: 'o/r',
      label: 'e2e',
      runs: 40,
      medianDurationMs: 310_000,
      peakBytes: null,
      peakCores: null
    }
  ]
};

describe('formatReport', () => {
  it('formats the sample report', () => {
    expect(formatReport(SAMPLE)).toBe(
      [
        'scheduler report 2026-11-21T12:00:00.000Z to 2026-11-28T12:00:00.000Z',
        'wall 168.0 h, busy 12.5 h',
        'units 340 (27.2 per busy hour)',
        'test files 5120 (409.6 per busy hour)',
        'median wait 4 s',
        'median slowdown 1.18',
        'reruns 6 (4 passed)',
        'forced 1',
        'abandoned 2',
        'requeued 3 of 410 steps',
        'machine cores median 5.2, p95 11.8, over 80% in 3% of samples',
        'cores in use while work waits, median 3.9 of 15',
        'runs 12, median 610 s, longest step 310 s',
        'waited no-room 95 s',
        'waited ahead 40 s',
        'braked swap 95 s',
        'braked kernel-cpu 12 s',
        'by label',
        '  o/r unit: 120 runs, median 42 s, peak 812 MiB, 6.1 cores',
        '  o/r e2e: 40 runs, median 310 s, peak n/a, n/a cores'
      ].join('\n')
    );
  });

  it('prints n/a for a share with no core count', () => {
    const text = formatReport({
      ...SAMPLE,
      busyCores: { median: 5.2, p95: 11.8, overShare: null }
    });
    expect(text.split('\n')).toContain(
      'machine cores median 5.2, p95 11.8, over 80% in n/a of samples'
    );
  });

  it('prints n/a for each null and leaves out empty blocks', () => {
    const text = formatReport({
      ...SAMPLE,
      unitsPerBusyHour: null,
      testFilesPerBusyHour: null,
      medianWaitMs: null,
      medianSlowdown: null,
      brakedMs: {},
      busyCores: null,
      coresWhileWaiting: null,
      waitMsByReason: {},
      runs: null,
      byLabel: []
    });
    const lines = text.split('\n');
    expect(lines).toHaveLength(14);
    expect(lines).toContain('machine cores n/a');
    expect(lines).toContain('units 340 (n/a per busy hour)');
    expect(lines).toContain('test files 5120 (n/a per busy hour)');
    expect(lines).toContain('median wait n/a');
    expect(lines).toContain('median slowdown n/a');
    expect(text).not.toContain('braked');
    expect(text).not.toContain('by label');
  });
});
