import { describe, expect, it } from 'vitest';
import { coreRate, nearPeak, OUTSIDE_SAMPLES, OUTSIDE_WINDOW_MS, outsideCores } from './cpu.js';

describe('coreRate', () => {
  it('is the cpu time over the time passed', () => {
    expect(coreRate({ at: 0, cpuMs: 1000 }, { at: 2000, cpuMs: 7000 })).toBe(3);
  });

  it('is 0 when the cpu time fell', () => {
    expect(coreRate({ at: 0, cpuMs: 7000 }, { at: 2000, cpuMs: 1000 })).toBe(0);
  });

  it('is null when no time passed or the clock went back', () => {
    expect(coreRate({ at: 5, cpuMs: 1 }, { at: 5, cpuMs: 2 })).toBeNull();
    expect(coreRate({ at: 5, cpuMs: 1 }, { at: 4, cpuMs: 2 })).toBeNull();
  });

  it('is null when either cpu time is', () => {
    expect(coreRate({ at: 0, cpuMs: null }, { at: 2000, cpuMs: 7000 })).toBeNull();
    expect(coreRate({ at: 0, cpuMs: 1000 }, { at: 2000, cpuMs: null })).toBeNull();
  });
});

describe('nearPeak', () => {
  it('is the value at rank ceil(0.9 n), whatever the order', () => {
    expect(nearPeak([1, 2, 3, 4, 5, 6, 7, 8, 9, 100])).toBe(9);
    expect(nearPeak([100, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toBe(9);
    expect(nearPeak([2, 10, 1])).toBe(10);
    expect(nearPeak([4])).toBe(4);
  });

  it('is null for none', () => {
    expect(nearPeak([])).toBeNull();
  });
});

describe('outsideCores', () => {
  it('is the mean of the readings', () => {
    expect(
      outsideCores(
        [
          { at: 0, cores: 2 },
          { at: 2000, cores: 5 }
        ],
        2000
      )
    ).toBe(3.5);
  });

  it('counts only the newest few', () => {
    const readings = [100, 1, 2, 3, 4, 5].map((cores, i) => ({ at: i, cores }));
    expect(OUTSIDE_SAMPLES).toBe(5);
    expect(outsideCores(readings, 10)).toBe(3);
  });

  it('leaves out a reading older than the window', () => {
    const readings = [
      { at: 0, cores: 9 },
      { at: 1, cores: 3 }
    ];
    expect(outsideCores(readings, OUTSIDE_WINDOW_MS)).toBe(6);
    expect(outsideCores(readings, OUTSIDE_WINDOW_MS + 1)).toBe(3);
    expect(outsideCores(readings, OUTSIDE_WINDOW_MS + 2)).toBeNull();
  });

  it('is null for none', () => {
    expect(outsideCores([], 0)).toBeNull();
  });
});
