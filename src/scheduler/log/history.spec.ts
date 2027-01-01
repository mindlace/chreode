import { describe, expect, it, vi } from 'vitest';
import type { History, LogRecord, UnitKey, UnitOutcome } from '../contract/index.js';
import { createHistory, loadHistory, median, samplePeak } from './history.js';
import { memoryFs } from './memory-fs.js';
import { openLog } from './writer.js';

const MIB = 1024 * 1024;
const KEY: UnitKey = { repo: 'o/r', label: 'unit', variant: '' };
let n = 0;

type Release = Extract<LogRecord, { type: 'release' }>;

function outcome(state: UnitOutcome['state'], durationMs: number): UnitOutcome {
  return { state, exitCode: null, durationMs };
}

function releaseRecord(
  grantId: string,
  o: Partial<{
    state: UnitOutcome['state'];
    durationMs: number;
    coRan: boolean;
    footprint: number | null;
    rss: number | null;
    cpuMs: number | null;
    peakCores: number | null;
  }>
): Release {
  return {
    v: 1,
    at: 2,
    type: 'release',
    grantId,
    outcome: outcome(o.state ?? 'passed', o.durationMs ?? 10_000),
    coRan: o.coRan ?? false,
    coRanWith: [],
    peakFootprintBytes: o.footprint === undefined ? 100 * MIB : o.footprint,
    peakRssBytes: o.rss === undefined ? 80 * MIB : o.rss,
    cpuMs: o.cpuMs === undefined ? null : o.cpuMs,
    ...(o.peakCores === undefined ? {} : { peakCores: o.peakCores })
  };
}

function grant(key: UnitKey): LogRecord {
  const id = `g${++n}`;
  return {
    v: 1,
    at: 1,
    type: 'grant',
    grantId: id,
    requestId: 'r',
    unitIndex: 0,
    attempt: 1,
    exclusive: false,
    unit: { key, cwd: '/w', command: 'x' },
    origin: 'run',
    waitMs: 0,
    alongside: []
  };
}

/** Observes one grant and its release; returns the grant id. */
function run(h: History, key: UnitKey, o: Parameters<typeof releaseRecord>[1] = {}): string {
  const g = grant(key) as Extract<LogRecord, { type: 'grant' }>;
  h.observe(g);
  h.observe(releaseRecord(g.grantId, o));
  return g.grantId;
}

describe('median', () => {
  it('is null for an empty list, the middle value, or the mean of the middle two', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('samplePeak', () => {
  it('prefers footprint, then rss, then 256 MiB for a short unit, else null', () => {
    expect(samplePeak(releaseRecord('x', { footprint: 5, rss: 7 }))).toBe(5);
    expect(samplePeak(releaseRecord('x', { footprint: null, rss: 7 }))).toBe(7);
    expect(samplePeak(releaseRecord('x', { footprint: null, rss: null, durationMs: 3999 }))).toBe(
      256 * MIB
    );
    expect(
      samplePeak(releaseRecord('x', { footprint: null, rss: null, durationMs: 4000 }))
    ).toBeNull();
  });
});

describe('createHistory', () => {
  it('has no estimate for an unseen key', () => {
    expect(createHistory().estimate(KEY)).toBeNull();
  });

  it('estimates from one release', () => {
    const h = createHistory();
    run(h, KEY);
    expect(h.estimate(KEY)).toEqual({
      samples: 1,
      peakBytes: 100 * MIB,
      durationMs: 10_000,
      soloDurationMs: 10_000,
      cpuCores: null,
      peakCores: null
    });
  });

  it('keeps the last ten samples', () => {
    const h = createHistory();
    run(h, KEY, { footprint: 900 * MIB });
    for (let i = 0; i < 10; i++) run(h, KEY);
    const e = h.estimate(KEY);
    expect(e?.samples).toBe(10);
    expect(e?.peakBytes).toBe(100 * MIB);
  });

  it('prefers footprint over resident size', () => {
    const a = createHistory();
    run(a, KEY, { footprint: 50 * MIB, rss: 70 * MIB });
    expect(a.estimate(KEY)?.peakBytes).toBe(50 * MIB);
    const b = createHistory();
    run(b, KEY, { footprint: null, rss: 70 * MIB });
    expect(b.estimate(KEY)?.peakBytes).toBe(70 * MIB);
  });

  it('gives a short unsampled unit 256 MiB', () => {
    const h = createHistory();
    run(h, KEY, { footprint: null, rss: null, durationMs: 3999 });
    expect(h.estimate(KEY)?.peakBytes).toBe(256 * MIB);
  });

  it('a long unsampled unit adds no peak', () => {
    const alone = createHistory();
    run(alone, KEY, { footprint: null, rss: null, durationMs: 4000 });
    expect(alone.estimate(KEY)).toBeNull();
    const beside = createHistory();
    run(beside, KEY, { footprint: null, rss: null, durationMs: 4000 });
    run(beside, KEY);
    expect(beside.estimate(KEY)).toMatchObject({ samples: 2, peakBytes: 100 * MIB });
  });

  it('takes the median duration of passed and exited runs', () => {
    const h = createHistory();
    run(h, KEY, { state: 'passed', durationMs: 1000 });
    run(h, KEY, { state: 'exited', durationMs: 3000 });
    run(h, KEY, { state: 'failed', durationMs: 90_000 });
    run(h, KEY, { state: 'passed', durationMs: 2000 });
    expect(h.estimate(KEY)?.durationMs).toBe(2000);
  });

  it('counts every run when none passed or exited', () => {
    const h = createHistory();
    run(h, KEY, { state: 'failed', durationMs: 1000 });
    run(h, KEY, { state: 'timed-out', durationMs: 3000 });
    expect(h.estimate(KEY)?.durationMs).toBe(2000);
  });

  it('solo median leaves out co-run releases', () => {
    const h = createHistory();
    run(h, KEY, { durationMs: 1000 });
    run(h, KEY, { durationMs: 5000, coRan: true });
    run(h, KEY, { durationMs: 3000 });
    expect(h.estimate(KEY)).toMatchObject({ durationMs: 3000, soloDurationMs: 2000 });
    const co = createHistory();
    run(co, KEY, { coRan: true });
    run(co, KEY, { coRan: true });
    expect(co.estimate(KEY)?.soloDurationMs).toBeNull();
  });

  it('cpuCores is the median of cpu time over duration', () => {
    const h = createHistory();
    run(h, KEY, { cpuMs: 20_000 });
    run(h, KEY, { cpuMs: 40_000 });
    run(h, KEY, { cpuMs: null });
    expect(h.estimate(KEY)?.cpuCores).toBe(3);
    const z = createHistory();
    run(z, KEY, { durationMs: 0, cpuMs: 5 });
    expect(z.estimate(KEY)?.cpuCores).toBeNull();
  });

  it('peakCores is the median of the near-peak cores', () => {
    const h = createHistory();
    for (const peakCores of [9, 2, 4, null]) run(h, KEY, { peakCores });
    expect(h.estimate(KEY)?.peakCores).toBe(4);
  });

  it('counts a short unit with no near-peak cores as 1, and leaves a long one out', () => {
    const h = createHistory();
    run(h, KEY, { peakCores: null, durationMs: 4000 });
    run(h, KEY, { durationMs: 4000 });
    expect(h.estimate(KEY)?.peakCores).toBeNull();
    run(h, KEY, { peakCores: null, durationMs: 3999 });
    expect(h.estimate(KEY)?.peakCores).toBe(1);
    run(h, KEY, { peakCores: 6, durationMs: 3999 });
    expect(h.estimate(KEY)?.peakCores).toBe(3.5);
  });

  it('ignores abandoned, interrupted and requeued releases', () => {
    const h = createHistory();
    run(h, KEY, { state: 'abandoned' });
    run(h, KEY, { state: 'requeued' });
    run(h, KEY, { state: 'interrupted' });
    expect(h.estimate(KEY)).toBeNull();
  });

  it('ignores a release with no grant, and a second release of one grant', () => {
    const h = createHistory();
    expect(() => h.observe(releaseRecord('nope', {}))).not.toThrow();
    expect(h.estimate(KEY)).toBeNull();
    const id = run(h, KEY);
    h.observe(releaseRecord(id, {}));
    expect(h.estimate(KEY)?.samples).toBe(1);
  });

  it('ignores other record types', () => {
    const h = createHistory();
    expect(() => h.observe({ v: 1, at: 1, type: 'scheduler-stop', reason: 'idle' })).not.toThrow();
    expect(h.estimate(KEY)).toBeNull();
  });

  it('observe does not throw on an incomplete grant or release', () => {
    const h = createHistory();
    const g = grant(KEY) as Extract<LogRecord, { type: 'grant' }>;
    const { unit: _unit, ...noUnit } = g;
    const { outcome: _outcome, ...noOutcome } = releaseRecord(g.grantId, {});
    expect(() => h.observe(noUnit as unknown as LogRecord)).not.toThrow();
    expect(() => h.observe(noOutcome as unknown as LogRecord)).not.toThrow();
    expect(h.estimate(KEY)).toBeNull();
  });

  it('keeps keys apart', () => {
    const h = createHistory();
    run(h, { ...KEY, label: 'e2e' });
    expect(h.estimate(KEY)).toBeNull();
  });
});

describe('variant fallback', () => {
  const v = (variant: string): UnitKey => ({ ...KEY, variant });
  function pooled(): History {
    const h = createHistory();
    run(h, v('aaa'), { footprint: 200 * MIB, durationMs: 1000, cpuMs: 1000 });
    run(h, v('bbb'), { footprint: 300 * MIB, durationMs: 3000, coRan: true, cpuMs: 9000 });
    run(h, v(''), { footprint: 100 * MIB, durationMs: 5000, cpuMs: null });
    return h;
  }

  it('computes each field over the pool of two variants and the empty variant', () => {
    expect(pooled().estimate(v('ccc'))).toEqual({
      samples: 3,
      peakBytes: 300 * MIB,
      durationMs: 3000,
      soloDurationMs: 3000,
      cpuCores: 2,
      peakCores: 1
    });
  });

  it('one huge run does not size every unseen variant', () => {
    const h = createHistory();
    for (let i = 0; i < 9; i++) run(h, v(`s${i}`));
    run(h, v('huge'), { footprint: 17_000 * MIB });
    expect(h.estimate(v('ccc'))?.peakBytes).toBe(100 * MIB);
    expect(h.estimate(v('huge'))?.peakBytes).toBe(17_000 * MIB);
  });

  it('the pool can hold more than ten samples', () => {
    const h = createHistory();
    for (let i = 0; i < 10; i++) run(h, v('aaa'));
    for (let i = 0; i < 2; i++) run(h, v(''));
    expect(h.estimate(v('ccc'))?.samples).toBe(12);
  });

  it('the duration is the pooled median, not a median of medians', () => {
    const h = createHistory();
    for (let i = 0; i < 3; i++) run(h, v('aaa'), { durationMs: 1000 });
    run(h, v('bbb'), { durationMs: 9000 });
    expect(h.estimate(v('ccc'))?.durationMs).toBe(1000);
  });

  it('an exact key with samples does not fall back', () => {
    expect(pooled().estimate(v('aaa'))).toMatchObject({ samples: 1, peakBytes: 200 * MIB });
  });

  it('no fallback for a key with samples and no peak', () => {
    const h = createHistory();
    run(h, v('ddd'), { footprint: null, rss: null, durationMs: 5000 });
    run(h, v('aaa'));
    expect(h.estimate(v('ddd'))).toBeNull();
  });

  it('an empty variant never falls back', () => {
    const h = createHistory();
    run(h, v('aaa'));
    expect(h.estimate(KEY)).toBeNull();
  });

  it('a pool with no peak gives null', () => {
    const h = createHistory();
    run(h, v('aaa'), { footprint: null, rss: null, durationMs: 5000 });
    expect(h.estimate(v('ccc'))).toBeNull();
  });

  it('an empty pool gives null', () => {
    const h = pooled();
    expect(h.estimate({ repo: 'o/r', label: 'other', variant: 'ccc' })).toBeNull();
  });
});

describe('loadHistory', () => {
  const DIR = '/sched/log';
  const NOW = Date.UTC(2026, 10, 28, 12);
  const DAY = 86_400_000;

  function setup() {
    const mem = memoryFs();
    const deps = { fs: mem.fs, now: () => NOW, error: vi.fn() };
    const log = openLog(DIR, deps);
    /** Logs one grant and its release at `at`. */
    const logRun = (at: number): void => {
      const g = grant(KEY) as Extract<LogRecord, { type: 'grant' }>;
      log.append({ ...g, at });
      log.append({ ...releaseRecord(g.grantId, {}), at: at + 1 });
    };
    return { mem, deps, log, logRun };
  }

  it('feeds grants and releases from the log', () => {
    const { deps, logRun } = setup();
    logRun(NOW - 1000);
    expect(loadHistory(DIR, {}, deps).estimate(KEY)?.samples).toBe(1);
  });

  it('loads a release from before peakCores was logged', () => {
    const { deps, log } = setup();
    const g = grant(KEY) as Extract<LogRecord, { type: 'grant' }>;
    const release = releaseRecord(g.grantId, {});
    log.append({ ...g, at: NOW - 1000 });
    log.append({ ...release, at: NOW - 999 });
    expect(release).not.toHaveProperty('peakCores');
    expect(loadHistory(DIR, {}, deps).estimate(KEY)).toMatchObject({
      peakBytes: 100 * MIB,
      peakCores: null
    });
  });

  it('reads the last 30 days by default', () => {
    const old = setup();
    old.logRun(NOW - 31 * DAY);
    expect(loadHistory(DIR, {}, old.deps).estimate(KEY)).toBeNull();
    const recent = setup();
    recent.logRun(NOW - 29 * DAY);
    expect(loadHistory(DIR, {}, recent.deps).estimate(KEY)).not.toBeNull();
  });

  it('honours days', () => {
    const { deps, logRun } = setup();
    logRun(NOW - 2 * DAY);
    expect(loadHistory(DIR, { days: 1 }, deps).estimate(KEY)).toBeNull();
  });

  it('parses only grant and release lines', () => {
    const { deps, log, logRun } = setup();
    logRun(NOW - 1000);
    for (let i = 0; i < 50; i++) {
      log.append({ v: 1, at: NOW - 500, type: 'scheduler-stop', reason: 'idle' });
    }
    const spy = vi.spyOn(JSON, 'parse');
    try {
      loadHistory(DIR, {}, deps);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('an absent directory gives an empty history', () => {
    const { deps } = setup();
    expect(() => loadHistory('/absent', {}, deps).estimate(KEY)).not.toThrow();
    expect(loadHistory('/absent', {}, deps).estimate(KEY)).toBeNull();
  });

  describe('never throws', () => {
    type GrantRec = Extract<LogRecord, { type: 'grant' }>;
    const AT = NOW - 1000;
    const FILE = `${DIR}/2026-11-28.jsonl`;
    const lines = (...recs: unknown[]): string =>
      recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const grantAt = (): GrantRec => ({ ...(grant(KEY) as GrantRec), at: AT });
    const releaseOf = (g: GrantRec): Release => ({ ...releaseRecord(g.grantId, {}), at: AT });
    /** A complete grant and release of KEY. */
    const complete = (): unknown[] => {
      const g = grantAt();
      return [g, releaseOf(g)];
    };
    const depsFor = (seed: Record<string, string>) => {
      const mem = memoryFs(seed);
      return { fs: mem.fs, now: () => NOW, error: vi.fn() };
    };
    /** Loads `body` as one day file and expects one sample from the complete run in it. */
    const expectOneSample = (body: string): void => {
      const deps = depsFor({ [FILE]: body });
      let h: History | undefined;
      expect(() => {
        h = loadHistory(DIR, {}, deps);
      }).not.toThrow();
      expect(h?.estimate(KEY)?.samples).toBe(1);
    };

    it('a directory that cannot be listed gives an empty history', () => {
      const deps = depsFor({});
      deps.fs.readdirSync = (() => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }) as unknown as typeof deps.fs.readdirSync;
      let h: History | undefined;
      expect(() => {
        h = loadHistory(DIR, {}, deps);
      }).not.toThrow();
      expect(h?.estimate(KEY)).toBeNull();
    });

    it('passes over a day file that cannot be read', () => {
      const early = `${DIR}/2026-11-27.jsonl`;
      const deps = depsFor({ [early]: lines(...complete()), [FILE]: lines(...complete()) });
      const read = deps.fs.readFileSync;
      deps.fs.readFileSync = ((path: string, ...rest: unknown[]) => {
        if (path === early) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return (read as (...a: unknown[]) => unknown)(path, ...rest);
      }) as unknown as typeof deps.fs.readFileSync;
      expect(loadHistory(DIR, {}, deps).estimate(KEY)?.samples).toBe(1);
    });

    it('skips a grant line with no unit', () => {
      const bad = grantAt();
      const { unit: _unit, ...noUnit } = bad;
      expectOneSample(lines(noUnit, releaseOf(bad), ...complete()));
    });

    it('skips a grant whose unit has no key', () => {
      const bad = grantAt();
      expectOneSample(lines({ ...bad, unit: {} }, releaseOf(bad), ...complete()));
    });

    it('skips a release line with no outcome', () => {
      const g = grantAt();
      const { outcome: _outcome, ...noOutcome } = releaseOf(g);
      expectOneSample(lines(g, noOutcome, ...complete()));
    });

    it('skips a grant or release line whose members have the wrong types', () => {
      const g1 = grantAt();
      const g2 = grantAt();
      const g3 = grantAt();
      const g4 = grantAt();
      const g5 = grantAt();
      expectOneSample(
        lines(
          { ...g1, grantId: 7 },
          { ...g2, unit: { ...g2.unit, key: { repo: 'o/r' } } },
          g3,
          { ...releaseOf(g3), outcome: 'passed' },
          g4,
          { ...releaseOf(g4), outcome: { state: 'passed' } },
          g5,
          { ...releaseOf(g5), peakCores: '3' },
          ...complete()
        )
      );
    });

    it('a history loaded from nothing learns from what it observes', () => {
      const h = loadHistory('/absent', {}, depsFor({}));
      run(h, KEY);
      expect(h.estimate(KEY)?.samples).toBe(1);
    });
  });

  it('observe keeps the estimate current after loading', () => {
    const { deps, logRun } = setup();
    logRun(NOW - 1000);
    const h = loadHistory(DIR, {}, deps);
    run(h, KEY);
    expect(h.estimate(KEY)?.samples).toBe(2);
  });
});
