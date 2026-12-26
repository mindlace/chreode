import { afterEach, expect, it, vi } from 'vitest';
import { gate, workers } from './index.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('returns at once inside a grant', () => {
  vi.stubEnv('CHREODE_GRANT', 'g1');
  expect(gate({ label: 'unit' })).toBeUndefined();
});

it('exports workers, which reads the allowance of its own process', () => {
  vi.stubEnv('CHREODE_CORES', '1');
  expect(workers(8)).toBe(1);
});
