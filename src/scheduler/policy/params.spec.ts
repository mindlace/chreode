import { describe, expect, it } from 'vitest';
import { ceilingOf, DEFAULTS, resolveParams } from './params.js';

describe('fit-fifo params', () => {
  it('holds exactly the eleven defaults', () => {
    expect(DEFAULTS).toEqual({
      settleMs: 8000,
      memFraction: 0.6,
      unknownBytes: 6e9,
      maxRunning: 0,
      brakePressureLevel: 2,
      brakeSwapOutPagesPerSec: 500,
      brakeKernelCpuCores: 1.5,
      brakeLoadPerCore: 1.5,
      cpuFraction: 0.8,
      unknownCores: 4,
      busyWaitMs: 300_000,
      shortUnitMs: 30_000
    });
  });

  it('gives a missing parameter its default', () => {
    expect(resolveParams({})).toEqual(DEFAULTS);
    expect(resolveParams({ memFraction: 0.5 })).toEqual({ ...DEFAULTS, memFraction: 0.5 });
  });

  it('keeps a parameter set to 0', () => {
    const p = resolveParams({ settleMs: 0, brakeSwapOutPagesPerSec: 0, busyWaitMs: 0 });
    expect(p.settleMs).toBe(0);
    expect(p.busyWaitMs).toBe(0);
    expect(p.brakeSwapOutPagesPerSec).toBe(0);
  });

  it('ignores names it does not know', () => {
    expect(resolveParams({ somethingElse: 9 })).toEqual(DEFAULTS);
  });

  describe('a value that is not a finite number', () => {
    const asParams = (p: Record<string, unknown>) => p as unknown as Record<string, number>;
    const bad: [string, unknown][] = [
      ['null', null],
      ['a string', '5'],
      ['a boolean', true],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity]
    ];

    for (const [label, value] of bad) {
      it(`takes the default when given ${label}`, () => {
        expect(resolveParams(asParams({ memFraction: value })).memFraction).toBe(
          DEFAULTS.memFraction
        );
        expect(resolveParams(asParams({ maxRunning: value })).maxRunning).toBe(DEFAULTS.maxRunning);
        expect(resolveParams(asParams({ memFraction: value }))).toEqual(DEFAULTS);
      });
    }

    it('leaves a finite number beside it as given', () => {
      expect(resolveParams(asParams({ memFraction: null, settleMs: 250 }))).toEqual({
        ...DEFAULTS,
        settleMs: 250
      });
      expect(resolveParams(asParams({ maxRunning: NaN, unknownBytes: 1e9 }))).toEqual({
        ...DEFAULTS,
        unknownBytes: 1e9
      });
    });
  });

  it('uses a finite number as given, whatever its size or sign', () => {
    const p = resolveParams({ maxRunning: -1, brakeSwapOutPagesPerSec: 1e12 });
    expect(p.maxRunning).toBe(-1);
    expect(p.brakeSwapOutPagesPerSec).toBe(1e12);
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
