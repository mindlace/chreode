import { describe, expect, it } from 'vitest';
import { schedulerPaths } from '../contract/index.js';
import type { ReportFlags } from '../contract/index.js';
import { memoryFs } from './memory-fs.js';
import { reportCommand, resolveLogCommandDeps } from './commands.js';
import { readLog } from './reader.js';
import { buildReport } from './report.js';
import { openLog } from './writer.js';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const H = 3_600_000;
const DAY = 24 * H;

function harness() {
  const m = memoryFs();
  const paths = schedulerPaths({ CHREODE_SCHEDULER_DIR: '/sched' });
  const out: string[] = [];
  const errors: string[] = [];
  const deps = {
    fs: m.fs,
    now: () => NOW,
    error: (e: string) => void errors.push(e),
    write: (t: string) => void out.push(t),
    paths
  };
  const seed = (agoMs: number, id = 'g1') => {
    const log = openLog(paths.logDir, deps);
    const at = NOW - agoMs;
    log.append({
      v: 1,
      at,
      type: 'grant',
      grantId: id,
      requestId: 'r',
      unitIndex: 0,
      attempt: 1,
      exclusive: false,
      unit: {
        key: { repo: 'o/r', label: 'unit', variant: '' },
        cwd: '/w',
        command: 'x',
        holds: []
      },
      origin: 'run',
      waitMs: 0,
      alongside: []
    });
    log.append({
      v: 1,
      at: at + 1000,
      type: 'release',
      grantId: id,
      outcome: { state: 'passed', exitCode: 0, durationMs: 1000 },
      coRan: false,
      coRanWith: [],
      peakFootprintBytes: null,
      peakRssBytes: null,
      cpuMs: null
    });
  };
  const run = (flags: ReportFlags = {}) => reportCommand(flags, null, deps);
  return { m, paths, out, errors, deps, seed, run };
}

describe('reportCommand', () => {
  it('writes the formatted report', async () => {
    const h = harness();
    h.seed(H);
    expect(await h.run()).toBe(0);
    const text = h.out.join('');
    expect(text.startsWith('scheduler report ')).toBe(true);
    expect(text).toContain('units 1 ');
    expect(text.endsWith('\n')).toBe(true);
    expect(h.errors).toEqual([]);
  });

  it('--json writes the Report as one line of JSON', async () => {
    const h = harness();
    h.seed(H);
    expect(await h.run({ json: true })).toBe(0);
    const text = h.out.join('');
    expect(text.endsWith('\n')).toBe(true);
    expect(text.trimEnd()).not.toContain('\n');
    const records = [...readLog(h.paths.logDir, {}, h.deps)];
    expect(JSON.parse(text)).toEqual(buildReport(records));
  });

  it('defaults to seven days', async () => {
    const h = harness();
    h.seed(8 * DAY);
    expect(await h.run()).toBe(0);
    expect(h.out).toEqual(['[chreode] no scheduler activity in this period\n']);
  });

  it('--since narrows the period', async () => {
    const h = harness();
    h.seed(H);
    expect(await h.run({ since: '30m' })).toBe(0);
    expect(h.out).toEqual(['[chreode] no scheduler activity in this period\n']);
  });

  it('a bad --since writes the error and exits 1', async () => {
    const h = harness();
    expect(await h.run({ since: 'soon' })).toBe(1);
    expect(h.errors[0]?.startsWith('[chreode] ')).toBe(true);
    expect(h.errors[0]).toContain('soon');
    expect(h.out).toEqual([]);
  });

  it('an empty log says so and exits 0', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.out).toEqual(['[chreode] no scheduler activity in this period\n']);
  });

  it('an empty log with --json writes the empty Report', async () => {
    const h = harness();
    expect(await h.run({ json: true })).toBe(0);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]!.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(h.out.join(''));
    expect(parsed).toEqual(buildReport([]));
    expect(parsed).toMatchObject({
      from: 0,
      to: 0,
      wallHours: 0,
      busyHours: 0,
      units: 0,
      testFiles: 0,
      reruns: 0,
      rerunsPassed: 0,
      forced: 0,
      abandoned: 0,
      unitsPerBusyHour: null,
      testFilesPerBusyHour: null,
      medianWaitMs: null,
      medianSlowdown: null,
      brakedMs: {},
      byLabel: []
    });
  });
});

describe('resolveLogCommandDeps', () => {
  it('the default readPolicyFile', () => {
    const m = memoryFs({
      '/ok.json': '{"params":{"a":1}}',
      '/bad.json': '{"params":',
      '/array.json': '[]',
      '/number.json': '42'
    });
    const { readPolicyFile } = resolveLogCommandDeps({ fs: m.fs });
    expect(readPolicyFile('/missing.json')).toBeNull();
    expect(readPolicyFile('/ok.json')).toEqual({ params: { a: 1 } });
    expect(() => readPolicyFile('/bad.json')).toThrow();
    expect(() => readPolicyFile('/array.json')).toThrow();
    expect(() => readPolicyFile('/number.json')).toThrow();
  });
});
