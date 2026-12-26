import { describe, expect, it } from 'vitest';
import type { MachineSample } from '../contract/index.js';
import { brakeSignals } from './brakes.js';
import { DEFAULTS } from './params.js';

const calm: MachineSample = {
  at: 10_000,
  loadAvg1: 1,
  pressureLevel: 1,
  swapUsedBytes: 0,
  swapOutPages: 1000,
  compressorBytes: 0,
  freeBytes: 8e9,
  kernelCpuMs: 0,
  kernelCores: 0.5
};

function sample(over: Partial<MachineSample>): MachineSample {
  return { ...calm, ...over };
}

const prev = sample({ at: 0, swapOutPages: 1000 });

describe('brakeSignals', () => {
  it('is empty when calm', () => {
    expect(brakeSignals(calm, prev, 10, DEFAULTS)).toEqual([]);
  });

  it('is empty with no sample', () => {
    expect(brakeSignals(null, prev, 10, DEFAULTS)).toEqual([]);
  });

  it('raises pressure at the level', () => {
    expect(brakeSignals(sample({ pressureLevel: 2 }), prev, 10, DEFAULTS)).toEqual(['pressure']);
  });

  it('raises pressure above the level', () => {
    expect(brakeSignals(sample({ pressureLevel: 4 }), prev, 10, DEFAULTS)).toEqual(['pressure']);
  });

  it('raises swap above the limit', () => {
    expect(brakeSignals(sample({ swapOutPages: 6001 }), prev, 10, DEFAULTS)).toEqual(['swap']);
  });

  it('does not raise swap at the limit', () => {
    expect(brakeSignals(sample({ swapOutPages: 6000 }), prev, 10, DEFAULTS)).toEqual([]);
  });

  it('does not raise swap without a previous sample', () => {
    expect(brakeSignals(sample({ swapOutPages: 9_000_000 }), null, 10, DEFAULTS)).toEqual([]);
  });

  it('does not raise swap when the sample counter is null', () => {
    expect(brakeSignals(sample({ swapOutPages: null }), prev, 10, DEFAULTS)).toEqual([]);
  });

  it('does not raise swap when the previous counter is null', () => {
    expect(
      brakeSignals(
        sample({ swapOutPages: 9_000_000 }),
        sample({ at: 0, swapOutPages: null }),
        10,
        DEFAULTS
      )
    ).toEqual([]);
  });

  it('does not raise swap when the counter went down', () => {
    expect(brakeSignals(sample({ swapOutPages: 10 }), prev, 10, DEFAULTS)).toEqual([]);
  });

  it('does not raise swap at the same timestamp', () => {
    expect(brakeSignals(sample({ at: 0, swapOutPages: 9_000_000 }), prev, 10, DEFAULTS)).toEqual(
      []
    );
  });

  it('does not raise swap when the timestamp goes backwards', () => {
    expect(
      brakeSignals(
        sample({ swapOutPages: 9_000_000 }),
        sample({ at: 20_000, swapOutPages: 1000 }),
        10,
        DEFAULTS
      )
    ).toEqual([]);
  });

  it('raises kernel above the limit', () => {
    expect(brakeSignals(sample({ kernelCores: 1.6 }), prev, 10, DEFAULTS)).toEqual(['kernel']);
  });

  it('does not raise kernel at the limit', () => {
    expect(brakeSignals(sample({ kernelCores: 1.5 }), prev, 10, DEFAULTS)).toEqual([]);
  });

  it('does not raise kernel when null', () => {
    expect(brakeSignals(sample({ kernelCores: null }), prev, 10, DEFAULTS)).toEqual([]);
  });

  it('raises load above the limit', () => {
    expect(brakeSignals(sample({ loadAvg1: 15.1 }), prev, 10, DEFAULTS)).toEqual(['load']);
  });

  it('does not raise load at the limit', () => {
    expect(brakeSignals(sample({ loadAvg1: 15 }), prev, 10, DEFAULTS)).toEqual([]);
  });

  it('does not raise load when the CPU use is measured', () => {
    expect(brakeSignals(sample({ loadAvg1: 100, busyCores: 3 }), prev, 10, DEFAULTS)).toEqual([]);
    expect(brakeSignals(sample({ loadAvg1: 100, busyCores: 0 }), prev, 10, DEFAULTS)).toEqual([]);
  });

  it('raises load when the CPU use is null', () => {
    expect(brakeSignals(sample({ loadAvg1: 100, busyCores: null }), prev, 10, DEFAULTS)).toEqual([
      'load'
    ]);
  });

  it('lists all four in table order', () => {
    const s = sample({ pressureLevel: 4, swapOutPages: 9_000_000, kernelCores: 3, loadAvg1: 40 });
    expect(brakeSignals(s, prev, 10, DEFAULTS)).toEqual(['pressure', 'swap', 'kernel', 'load']);
  });

  it('raises swap with a limit of 0', () => {
    const params = { ...DEFAULTS, brakeSwapOutPagesPerSec: 0 };
    expect(brakeSignals(sample({ swapOutPages: 1001 }), prev, 10, params)).toEqual(['swap']);
  });
});
