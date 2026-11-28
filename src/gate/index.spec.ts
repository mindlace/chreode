import { afterEach, expect, it, vi } from 'vitest';
import { gate } from './index.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('returns at once inside a grant', () => {
  vi.stubEnv('CHREODE_GRANT', 'g1');
  expect(gate({ label: 'unit' })).toBeUndefined();
});
