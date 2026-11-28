import { describe, expect, it } from 'vitest';
import type { LogRecord, PolicyInput } from '../contract/index.js';
import { fakePolicy } from '../contract/fakes.js';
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
