import { describe, expect, it } from 'vitest';
import type { MachineSample } from '../contract/index.js';
import { thrashSignals } from './brakes.js';
import { DEFAULTS } from './params.js';

const sample = (over: Partial<MachineSample> = {}): MachineSample => ({
  at: 10_000,
  loadAvg1: 1,
  pressureLevel: 1,
  swapUsedBytes: 0,
  swapOutPages: 1000,
  swapInPages: 1000,
  compressorBytes: 0,
  freeBytes: 0,
  kernelCpuMs: 0,
  kernelCores: 0,
  ...over
});
// 10 seconds before `sample`, so 5000 more pages is 500 a second
const prev = sample({ at: 0 });
const signals = (over: Partial<MachineSample>, previous: MachineSample | null = prev): string[] =>
  thrashSignals(sample(over), previous, DEFAULTS);

describe('thrashSignals', () => {
  it('gives pressure at level 4, whatever the swap', () => {
    expect(signals({ pressureLevel: 4 })).toEqual(['pressure']);
    expect(signals({ pressureLevel: 4, swapInPages: 9_000_000 })).toEqual(['pressure']);
    expect(signals({ pressureLevel: 4 }, null)).toEqual(['pressure']);
  });

  it('gives pressure and swap-in at level 2 above the rate, not at it', () => {
    expect(signals({ pressureLevel: 2, swapInPages: 6001 })).toEqual(['pressure', 'swap-in']);
    expect(signals({ pressureLevel: 2, swapInPages: 6000 })).toEqual([]);
  });

  it('follows brakeSwapInPagesPerSec', () => {
    const params = { ...DEFAULTS, brakeSwapInPagesPerSec: 0 };
    const s = sample({ pressureLevel: 2, swapInPages: 1001 });
    expect(thrashSignals(s, prev, params)).toEqual(['pressure', 'swap-in']);
  });

  it.each<[string, Partial<MachineSample>]>([
    ['a calm machine', {}],
    ['level 2 alone', { pressureLevel: 2 }],
    ['swap-ins alone', { swapInPages: 9_000_000 }],
    ['swap writes alone', { swapOutPages: 9_000_000 }],
    ['level 2 with swap writes', { pressureLevel: 2, swapOutPages: 9_000_000 }],
    ['kernel CPU alone', { kernelCores: 12 }],
    ['the load average alone', { loadAvg1: 500 }]
  ])('gives nothing for %s', (_name, over) => {
    expect(signals(over)).toEqual([]);
  });

  describe('a swap-in rate that cannot be read', () => {
    const over = { pressureLevel: 2, swapInPages: 9_000_000 } as const;

    it.each<[string, MachineSample | null]>([
      ['no sample before', null],
      ['a sample before that did not measure it', sample({ at: 0, swapInPages: null })],
      ['a sample before from an older log', sample({ at: 0, swapInPages: undefined })],
      ['two samples of the same time', sample({ swapInPages: 0 })],
      ['a clock that went back', sample({ at: 20_000, swapInPages: 0 })],
      ['a sample before more than 10 seconds older', sample({ at: -1, swapInPages: 0 })]
    ])('gives nothing with %s', (_name, previous) => {
      expect(signals(over, previous)).toEqual([]);
    });

    it('gives nothing when this sample did not measure it', () => {
      expect(signals({ pressureLevel: 2, swapInPages: null })).toEqual([]);
      expect(signals({ pressureLevel: 2, swapInPages: undefined })).toEqual([]);
    });
  });
});
