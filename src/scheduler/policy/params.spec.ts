import { describe, expect, it } from 'vitest';
import { ceilingOf, DEFAULTS, resolveParams } from './params.js';

describe('fit-fifo params', () => {
  it('holds exactly the eight defaults', () => {
    expect(DEFAULTS).toEqual({
      settleMs: 8000,
      memFraction: 0.6,
      unknownBytes: 6e9,
      maxRunning: 0,
      brakePressureLevel: 2,
      brakeSwapOutPagesPerSec: 500,
      brakeKernelCpuCores: 1.5,
      brakeLoadPerCore: 1.5
    });
  });

  it('gives a missing parameter its default', () => {
    expect(resolveParams({})).toEqual(DEFAULTS);
    expect(resolveParams({ memFraction: 0.5 })).toEqual({ ...DEFAULTS, memFraction: 0.5 });
  });

  it('keeps a parameter set to 0', () => {
    const p = resolveParams({ settleMs: 0, brakeSwapOutPagesPerSec: 0 });
    expect(p.settleMs).toBe(0);
    expect(p.brakeSwapOutPagesPerSec).toBe(0);
  });

  it('ignores names it does not know', () => {
    expect(resolveParams({ somethingElse: 9 })).toEqual(DEFAULTS);
  });

  it('derives the ceiling from the cores when maxRunning is 0', () => {
    expect(ceilingOf(DEFAULTS, 15)).toBe(5);
    expect(ceilingOf(DEFAULTS, 8)).toBe(2);
    expect(ceilingOf(DEFAULTS, 1)).toBe(2);
  });

  it('uses a set maxRunning as the ceiling', () => {
    expect(ceilingOf({ ...DEFAULTS, maxRunning: 1 }, 15)).toBe(1);
    expect(ceilingOf({ ...DEFAULTS, maxRunning: 9 }, 15)).toBe(9);
  });
});
