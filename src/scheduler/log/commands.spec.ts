import { describe, expect, it } from 'vitest';
import { schedulerPaths } from '../contract/index.js';
import type {
  LogRecord,
  Policy,
  PolicyFile,
  PolicyInput,
  ReplayFlags,
  ReportFlags
} from '../contract/index.js';
import { fakePolicy } from '../contract/fakes.js';
import { memoryFs } from './memory-fs.js';
import { replayCommand, reportCommand, resolveLogCommandDeps } from './commands.js';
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
        // Logs from before 1.0 have it in every unit, and still load.
        ...{ holds: ['port:4173'] }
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
    h.seed(8 * DAY, 'old');
    h.seed(6 * DAY, 'new');
    expect(await h.run()).toBe(0);
    expect(h.out.join('')).toContain('units 1 ');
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

  it('an error after the flags are read writes the error and exits 1', async () => {
    const h = harness();
    h.seed(H); // the reader only formats the period's first day once a log directory exists
    expect(await h.run({ since: '200000000d' })).toBe(1);
    expect(h.errors[0]?.startsWith('[chreode] ')).toBe(true);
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
      '/number.json': '42',
      '/params-string.json': '{"params":"x"}',
      '/params-array.json': '{"params":[2]}',
      '/params-value.json': '{"params":{"maxRunning":"2"}}',
      '/policy-number.json': '{"policy":7}',
      '/policy-ok.json': '{"policy":"fit-fifo"}',
      '/empty.json': '{}'
    });
    const { readPolicyFile } = resolveLogCommandDeps({ fs: m.fs });
    expect(readPolicyFile('/missing.json')).toBeNull();
    expect(readPolicyFile('/ok.json')).toEqual({ params: { a: 1 } });
    expect(() => readPolicyFile('/bad.json')).toThrow('/bad.json');
    expect(() => readPolicyFile('/array.json')).toThrow();
    expect(() => readPolicyFile('/number.json')).toThrow();
    for (const p of [
      '/params-string.json',
      '/params-array.json',
      '/params-value.json',
      '/policy-number.json'
    ]) {
      expect(() => readPolicyFile(p)).toThrow(p);
    }
    expect(readPolicyFile('/policy-ok.json')).toEqual({ policy: 'fit-fifo' });
    expect(readPolicyFile('/empty.json')).toEqual({});
  });
});

describe('replayCommand', () => {
  const POLICY_FILE = '/sched/policy.json';

  function replayHarness(
    files: Record<string, PolicyFile | null | Error> = {},
    makePolicy: (seen: PolicyInput[]) => Policy = (seen) =>
      fakePolicy((input) => {
        seen.push(input);
        return { admit: input.now === 1 ? 'a' : null };
      })
  ) {
    const h = harness();
    const seen: PolicyInput[] = [];
    const policy = makePolicy(seen);
    const getPolicy = (name: string): Policy => {
      if (name !== 'fake') throw new Error(`unknown policy ${name}`);
      return policy;
    };
    const readPolicyFile = (path: string): PolicyFile | null => {
      const entry = files[path] ?? null;
      if (entry instanceof Error) throw entry;
      return entry;
    };
    const seedDecisions = (agoMs: number, count = 3) => {
      const log = openLog(h.paths.logDir, h.deps);
      for (let i = 0; i < count; i++) {
        const record: LogRecord = {
          v: 1,
          at: NOW - agoMs + i,
          type: 'decision',
          input: {
            now: 1,
            machine: { platform: 'darwin', cores: 15, totalMemBytes: 24 * 2 ** 30 },
            sample: null,
            previousSample: null,
            running: [],
            waiting: [],
            lastAdmissionAt: null,
            params: { recorded: 1 }
          },
          decision: { admit: 'a', braked: [], reasons: {}, recheckInMs: 5000 }
        };
        log.append(record);
      }
    };
    const run = (flags: ReplayFlags = { policy: 'fake' }) =>
      replayCommand(flags, null, { ...h.deps, getPolicy, readPolicyFile });
    return { ...h, seen, seedDecisions, run };
  }

  it('writes the five counts and the share', async () => {
    const h = replayHarness();
    h.seedDecisions(H);
    expect(await h.run()).toBe(0);
    expect(h.out.join('')).toBe(
      'replay of fake over 3 decisions\nsame 3 (100%)\nadmitted another unit 0\n' +
        'admitted where recorded waited 0\nwaited where recorded admitted 0\n'
    );
    expect(h.errors).toEqual([]);
  });

  it('takes params from --params', async () => {
    const h = replayHarness({
      '/p.json': { params: { maxRunning: 2 } },
      [POLICY_FILE]: { params: { maxRunning: 9 } }
    });
    h.seedDecisions(H);
    expect(await h.run({ policy: 'fake', params: '/p.json' })).toBe(0);
    expect(h.seen.map((i) => i.params)).toEqual(Array(3).fill({ maxRunning: 2 }));
  });

  it('takes params from policy.json without --params', async () => {
    const h = replayHarness({ [POLICY_FILE]: { params: { maxRunning: 9 } } });
    h.seedDecisions(H);
    expect(await h.run()).toBe(0);
    expect(h.seen.map((i) => i.params)).toEqual(Array(3).fill({ maxRunning: 9 }));
  });

  it('uses no params when policy.json is missing', async () => {
    const h = replayHarness({ [POLICY_FILE]: null });
    h.seedDecisions(H);
    expect(await h.run()).toBe(0);
    expect(h.seen.map((i) => i.params)).toEqual(Array(3).fill({}));
  });

  it('an unknown policy writes the error and exits 1', async () => {
    const h = replayHarness();
    h.seedDecisions(H);
    expect(await h.run({ policy: 'nope' })).toBe(1);
    expect(h.errors).toEqual(['[chreode] unknown policy nope']);
    expect(h.out).toEqual([]);
  });

  it('a --params file that does not parse writes the error and exits 1', async () => {
    const h = replayHarness({ '/p.json': new Error('bad json in /p.json') });
    h.seedDecisions(H);
    expect(await h.run({ policy: 'fake', params: '/p.json' })).toBe(1);
    expect(h.errors[0]).toBe('[chreode] bad json in /p.json');
    expect(h.out).toEqual([]);
  });

  it('a missing --params file exits 1', async () => {
    const h = replayHarness({ '/p.json': null });
    h.seedDecisions(H);
    expect(await h.run({ policy: 'fake', params: '/p.json' })).toBe(1);
    expect(h.errors[0]).toBe('[chreode] cannot read params file /p.json');
    expect(h.out).toEqual([]);
  });

  it('a policy that throws exits 1', async () => {
    const h = replayHarness({}, () =>
      fakePolicy(() => {
        throw new Error('boom');
      })
    );
    h.seedDecisions(H);
    expect(await h.run()).toBe(1);
    expect(h.errors[0]).toBe('[chreode] boom');
    expect(h.out).toEqual([]);
  });

  it('no decisions in the period', async () => {
    const h = replayHarness();
    expect(await h.run()).toBe(0);
    expect(h.out.join('').split('\n')[1]).toBe('same 0 (n/a)');
  });

  it('defaults to seven days', async () => {
    const h = replayHarness();
    h.seedDecisions(8 * DAY, 2);
    h.seedDecisions(6 * DAY, 3);
    expect(await h.run()).toBe(0);
    expect(h.out.join('').split('\n')[0]).toBe('replay of fake over 3 decisions');
  });

  it('--since narrows the period', async () => {
    const h = replayHarness();
    h.seedDecisions(H);
    expect(await h.run({ policy: 'fake', since: '30m' })).toBe(0);
    expect(h.out.join('').split('\n')[0]).toBe('replay of fake over 0 decisions');
  });

  it('a bad --since writes the error and exits 1', async () => {
    const h = replayHarness();
    h.seedDecisions(H);
    expect(await h.run({ policy: 'fake', since: 'soon' })).toBe(1);
    expect(h.errors[0]?.startsWith('[chreode] ')).toBe(true);
    expect(h.errors[0]).toContain('soon');
    expect(h.out).toEqual([]);
  });

  it('ignores the policy named in a --params file', async () => {
    const h = replayHarness({ '/p.json': { policy: 'nope', params: { maxRunning: 2 } } });
    h.seedDecisions(H);
    expect(await h.run({ policy: 'fake', params: '/p.json' })).toBe(0);
    expect(h.out.join('').split('\n')[0]).toBe('replay of fake over 3 decisions');
    expect(h.seen.map((i) => i.params)).toEqual(Array(3).fill({ maxRunning: 2 }));
  });

  it('a --params file with no params gives none', async () => {
    const h = replayHarness({ '/p.json': {}, [POLICY_FILE]: { params: { maxRunning: 9 } } });
    h.seedDecisions(H);
    expect(await h.run({ policy: 'fake', params: '/p.json' })).toBe(0);
    expect(h.seen.map((i) => i.params)).toEqual(Array(3).fill({}));
  });

  it('a machine policy.json that does not parse exits 1', async () => {
    const h = replayHarness({ [POLICY_FILE]: new Error('bad json in /sched/policy.json') });
    h.seedDecisions(H);
    expect(await h.run()).toBe(1);
    expect(h.errors[0]).toBe('[chreode] bad json in /sched/policy.json');
    expect(h.out).toEqual([]);
  });
});
