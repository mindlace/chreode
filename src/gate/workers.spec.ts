import { describe, expect, it } from 'vitest';
import { workersFrom } from './workers.js';

describe('workersFrom', () => {
  it('takes the allowance, capped by max', () => {
    expect(workersFrom(8, { CHREODE_CORES: '5' }, 15)).toBe(5);
    expect(workersFrom(4, { CHREODE_CORES: '5' }, 15)).toBe(4);
  });

  it('takes 80% of the machine without an allowance', () => {
    expect(workersFrom(20, {}, 15)).toBe(12);
  });

  it.each(['', '0', '-3', '2.5', 'x'])('takes 80%% of the machine for %j', (bad) => {
    expect(workersFrom(20, { CHREODE_CORES: bad }, 15)).toBe(12);
  });

  it('is at least 1', () => {
    expect(workersFrom(0, {}, 1)).toBe(1);
  });
});
