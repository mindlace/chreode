import { describe, expect, it } from 'vitest';
import { DEFAULTS, resolveParams, resolveThroughputParams, THROUGHPUT_DEFAULTS } from './params.js';

describe('fit-fifo params', () => {
  it('holds exactly the five defaults', () => {
    expect(DEFAULTS).toEqual({
      memFraction: 0.75,
      unknownBytes: 6e9,
      brakeSwapInPagesPerSec: 500,
      brakeAfterMs: 10_000,
      shortUnitMs: 30_000
    });
  });

  it('gives a missing parameter its default', () => {
    expect(resolveParams({})).toEqual(DEFAULTS);
    expect(resolveParams({ memFraction: 0.5 })).toEqual({ ...DEFAULTS, memFraction: 0.5 });
  });

  it('keeps a parameter set to 0', () => {
    const p = resolveParams({ shortUnitMs: 0, brakeSwapInPagesPerSec: 0 });
    expect(p.shortUnitMs).toBe(0);
    expect(p.brakeSwapInPagesPerSec).toBe(0);
  });

  it('ignores names it does not know', () => {
    // All but the first were parameters once, so an old policy.json may name them.
    const named = {
      somethingElse: 9,
      maxRunning: 2,
      settleMs: 0,
      brakePressureLevel: 1,
      brakeSwapOutPagesPerSec: 0,
      brakeKernelCpuCores: 0,
      brakeLoadPerCore: 0
    };
    expect(resolveParams(named)).toEqual(DEFAULTS);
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
        expect(resolveParams(asParams({ memFraction: value }))).toEqual(DEFAULTS);
      });
    }

    it('leaves a finite number beside it as given', () => {
      expect(resolveParams(asParams({ memFraction: null, shortUnitMs: 250 }))).toEqual({
        ...DEFAULTS,
        shortUnitMs: 250
      });
      expect(resolveParams(asParams({ shortUnitMs: NaN, unknownBytes: 1e9 }))).toEqual({
        ...DEFAULTS,
        unknownBytes: 1e9
      });
    });
  });

  it('uses a finite number as given, whatever its size or sign', () => {
    const p = resolveParams({ shortUnitMs: -1, brakeSwapInPagesPerSec: 1e12 });
    expect(p.shortUnitMs).toBe(-1);
    expect(p.brakeSwapInPagesPerSec).toBe(1e12);
  });
});

describe('throughput params', () => {
  it('has passLimitMs beside the shared ones, and ignores shortUnitMs', () => {
    const { shortUnitMs: _, ...shared } = DEFAULTS;
    expect(THROUGHPUT_DEFAULTS).toEqual({ ...shared, passLimitMs: 300_000 });
    expect(resolveThroughputParams({ shortUnitMs: 1, passLimitMs: 0, memFraction: NaN })).toEqual({
      ...shared,
      passLimitMs: 0
    });
  });
});
