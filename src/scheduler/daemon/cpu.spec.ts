import { describe, expect, it } from 'vitest';
import { FRESH_MS, nearPeak, OUTSIDE_SAMPLES, OUTSIDE_WINDOW_MS, outsideCores } from './cpu.js';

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

  it('is null on an empty machine once the newest is over 5 s old, and the mean until then', () => {
    const readings = [
      { at: 0, cores: 2 },
      { at: 4000, cores: 4 }
    ];
    expect(FRESH_MS).toBe(5000);
    expect(outsideCores(readings, 9000, true)).toBe(3);
    expect(outsideCores(readings, 9001, true)).toBeNull();
    expect(outsideCores(readings, 9001, false)).toBe(3);
    expect(outsideCores([], 0, true)).toBeNull();
  });
});
