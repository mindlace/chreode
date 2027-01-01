import { describe, expect, it } from 'vitest';
import type { LogRecord, PolicyInput } from '../contract/index.js';
import { fakePolicy } from '../contract/fakes.js';
import { fitFifo } from '../policy/fit-fifo.js';
import { throughput } from '../policy/throughput.js';
import { replay } from './replay.js';

function decision(admit: string | null, params: Record<string, number> = { old: 1 }): LogRecord {
  return {
    v: 1,
    at: 1,
    type: 'decision',
    input: {
      now: 1,
      machine: { platform: 'darwin', cores: 15, totalMemBytes: 24 * 2 ** 30 },
      sample: null,
      previousSample: null,
      running: [],
      waiting: [],
      lastAdmissionAt: null,
      params
    },
    decision: { admit, braked: [], reasons: {}, recheckInMs: 5000 }
  };
}

const stop: LogRecord = { v: 1, at: 2, type: 'scheduler-stop', reason: 'idle' };
const records = (): LogRecord[] => [decision('a'), stop, decision(null), decision('b')];

const policies = [fitFifo, throughput];

describe('replay', () => {
  it('a policy that agrees', () => {
    const answers = ['a', null, 'b'];
    const policy = fakePolicy(() => ({ admit: answers.shift() ?? null }));
    expect(replay(records(), policy, {})).toEqual({
      policy: 'fake',
      decisions: 3,
      same: 3,
      admittedOther: 0,
      admittedWhereRecordedWaited: 0,
      waitedWhereRecordedAdmitted: 0
    });
  });

  it('a policy that admits another unit', () => {
    const policy = fakePolicy(() => ({ admit: 'z' }));
    expect(replay(records(), policy, {})).toMatchObject({
      decisions: 3,
      same: 0,
      admittedOther: 2,
      admittedWhereRecordedWaited: 1,
      waitedWhereRecordedAdmitted: 0
    });
  });

  it('a policy that never admits', () => {
    const policy = fakePolicy(() => ({ admit: null }));
    expect(replay(records(), policy, {})).toMatchObject({
      decisions: 3,
      same: 1,
      admittedOther: 0,
      admittedWhereRecordedWaited: 0,
      waitedWhereRecordedAdmitted: 2
    });
  });

  it('replaces the recorded params', () => {
    const seen: PolicyInput[] = [];
    const policy = fakePolicy((input) => {
      seen.push(input);
      return {};
    });
    replay(records(), policy, { maxRunning: 2 });
    expect(seen).toHaveLength(3);
    for (const input of seen) {
      expect(input.params).toEqual({ maxRunning: 2 });
      const { params: _p, ...rest } = input;
      const { params: _q, ...recorded } = (decision(null) as { input: PolicyInput }).input;
      expect(rest).toEqual(recorded);
    }
  });

  it.each(policies)('a 0.4.x decision record replays under today’s $name', (policy) => {
    const old = decision('w1') as Extract<LogRecord, { type: 'decision' }>;
    const unit = (label: string) => ({
      key: { repo: 'r', label, variant: '' },
      cwd: '/',
      command: 'true',
      holds: []
    });
    const estimate = {
      samples: 3,
      peakBytes: 1e9,
      durationMs: 1000,
      soloDurationMs: null,
      cpuCores: 2
    };
    const waiting = [
      { id: 'w1', unit: unit('a'), origin: 'signoff', enqueuedAt: 0, wantedAt: 0, estimate }
    ] satisfies PolicyInput['waiting'];
    const running = [
      {
        grantId: 'g1',
        unit: unit('b'),
        origin: 'signoff',
        grantedAt: 0,
        exclusive: false,
        estimate,
        tree: null
      }
    ] satisfies PolicyInput['running'];
    const sample = {
      at: 1,
      loadAvg1: 1,
      pressureLevel: 1,
      swapUsedBytes: 0,
      swapOutPages: 0,
      compressorBytes: 0,
      freeBytes: 8e9,
      kernelCpuMs: 0,
      kernelCores: 0
    } satisfies PolicyInput['sample'];
    const empty: LogRecord = { ...old, input: { ...old.input, sample, waiting } };
    const beside: LogRecord = { ...old, input: { ...old.input, sample, waiting, running } };
    expect(replay([empty, beside], policy, {})).toEqual({
      policy: policy.name,
      decisions: 2,
      same: 2,
      admittedOther: 0,
      admittedWhereRecordedWaited: 0,
      waitedWhereRecordedAdmitted: 0
    });
  });

  it.each(policies)('a 0.5 decision braked by a removed rule replays under $name', (policy) => {
    const old = decision(null) as Extract<LogRecord, { type: 'decision' }>;
    const unit = { key: { repo: 'r', label: 'a', variant: '' }, cwd: '/', command: 'x', holds: [] };
    const estimate = {
      samples: 3,
      peakBytes: 1e9,
      durationMs: 1000,
      soloDurationMs: null,
      cpuCores: 2
    };
    const sample = {
      at: 1,
      loadAvg1: 99,
      pressureLevel: 2,
      swapUsedBytes: 0,
      swapOutPages: 9_000_000,
      compressorBytes: 0,
      freeBytes: 8e9,
      kernelCpuMs: 0,
      kernelCores: 9
    } satisfies PolicyInput['sample'];
    const record: LogRecord = {
      ...old,
      input: {
        ...old.input,
        sample,
        previousSample: { ...sample, at: 0, swapOutPages: 0 },
        waiting: [{ id: 'w', unit, origin: 'signoff', enqueuedAt: 0, wantedAt: 0, estimate }],
        running: [
          {
            grantId: 'g',
            unit,
            origin: 'signoff',
            grantedAt: 0,
            exclusive: false,
            estimate,
            tree: null
          }
        ]
      },
      decision: { ...old.decision, braked: ['pressure', 'swap', 'kernel', 'load'] }
    };
    const params = { brakePressureLevel: 2, brakeLoadPerCore: 1.5 };
    expect(replay([record], policy, params)).toMatchObject({
      decisions: 1,
      admittedWhereRecordedWaited: 1
    });
  });

  it('no decision records', () => {
    const policy = fakePolicy(() => ({}));
    expect(replay([stop], policy, {})).toEqual({
      policy: 'fake',
      decisions: 0,
      same: 0,
      admittedOther: 0,
      admittedWhereRecordedWaited: 0,
      waitedWhereRecordedAdmitted: 0
    });
  });
});
