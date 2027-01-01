import { describe, expect, it } from 'vitest';
import { nearPeak } from './cpu.js';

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
