import { describe, expect, it } from 'vitest';
import { fakeHistory, fakePolicy, fakeProbe, keyOf, memoryLog } from './fakes.js';
import type { LogRecord, MachineSample, PolicyInput, TreeSample, UnitEstimate } from './index.js';

const sample = (at: number): MachineSample => ({
  at,
  loadAvg1: 0,
  pressureLevel: 1,
  swapUsedBytes: null,
  swapOutPages: null,
  compressorBytes: null,
  freeBytes: 0,
  kernelCpuMs: null,
  kernelCores: null
});
const tree = (grantId: string): TreeSample => ({
  grantId,
  at: 0,
  processes: 1,
  rssBytes: 1,
  footprintBytes: null,
  cpuMs: null
});
const INPUT: PolicyInput = {
  now: 0,
  machine: { platform: 'darwin', cores: 1, totalMemBytes: 1 },
  sample: null,
  previousSample: null,
  running: [],
  waiting: [],
  lastAdmissionAt: null,
  params: {}
};
const STOP: LogRecord = { v: 1, at: 1, type: 'scheduler-stop', reason: 'idle' };
const NO_FOOTPRINT = { footprint: false };

describe('keyOf', () => {
  it('joins repo, label and variant with a space', () => {
    expect(keyOf({ repo: 'o/n', label: 'unit', variant: 'abc' })).toBe('o/n unit abc');
    expect(keyOf({ repo: 'o/n', label: 'unit', variant: '' })).toBe('o/n unit ');
  });
});

describe('fakeProbe', () => {
  it('returns its samples in order and repeats the last one', async () => {
    const probe = fakeProbe({
      machine: [sample(1), sample(2)],
      trees: [[tree('g1')], [tree('g2')]]
    });
    expect([await probe.machine(), await probe.machine(), await probe.machine()]).toEqual([
      sample(1),
      sample(2),
      sample(2)
    ]);
    expect([
      await probe.trees([], NO_FOOTPRINT),
      await probe.trees([], NO_FOOTPRINT),
      await probe.trees([], NO_FOOTPRINT)
    ]).toEqual([[tree('g1')], [tree('g2')], [tree('g2')]]);
  });

  it.each([{}, { machine: [], trees: [] }])(
    'with nothing scripted (%j), gives the idle sample and no trees',
    async (script) => {
      const probe = fakeProbe(script);
      expect(await probe.machine()).toEqual(sample(0));
      expect(await probe.trees([], NO_FOOTPRINT)).toEqual([]);
    }
  );
});

describe('fakePolicy', () => {
  it('is named fake, version 1, with no defaults', () => {
    expect(fakePolicy(() => ({}))).toMatchObject({ name: 'fake', version: 1, defaults: {} });
  });

  it('fills what its function leaves out', () => {
    expect(fakePolicy(() => ({})).decide(INPUT)).toEqual({
      admit: null,
      braked: [],
      reasons: {},
      recheckInMs: 5000
    });
  });

  it('keeps what its function returns, and hands it the input', () => {
    const seen: PolicyInput[] = [];
    const policy = fakePolicy((input) => {
      seen.push(input);
      return { admit: 'u1', braked: ['load'] };
    });
    expect(policy.decide(INPUT)).toEqual({
      admit: 'u1',
      braked: ['load'],
      reasons: {},
      recheckInMs: 5000
    });
    expect(seen).toEqual([INPUT]);
  });
});

describe('memoryLog', () => {
  it('keeps what is appended, in order', async () => {
    const log = memoryLog();
    log.append(STOP);
    log.append({ ...STOP, at: 2 });
    expect(log.records).toEqual([STOP, { ...STOP, at: 2 }]);
    await expect(log.close()).resolves.toBeUndefined();
  });
});

describe('fakeHistory', () => {
  it('looks estimates up by keyOf and records what it observes', () => {
    const estimate: UnitEstimate = {
      samples: 1,
      peakBytes: 1,
      durationMs: 1,
      soloDurationMs: null,
      cpuCores: null
    };
    const key = { repo: 'o/n', label: 'unit', variant: '' };
    const history = fakeHistory({ [keyOf(key)]: estimate });
    expect(history.estimate(key)).toBe(estimate);
    expect(history.estimate({ ...key, label: 'other' })).toBeNull();
    history.observe(STOP);
    expect(history.observed).toEqual([STOP]);
  });
});
