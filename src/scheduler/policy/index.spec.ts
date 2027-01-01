import { describe, expect, it } from 'vitest';
import type { PolicyInput } from '../contract/index.js';
import { fitFifo } from './fit-fifo.js';
import { getPolicy } from './index.js';
import { throughput } from './throughput.js';

const input: PolicyInput = {
  now: 100_000,
  machine: { platform: 'darwin', cores: 12, totalMemBytes: 100e9 },
  sample: null,
  previousSample: null,
  running: [],
  waiting: [
    {
      id: 'a',
      unit: { key: { repo: 'r', label: 'a', variant: '' }, cwd: '/', command: 'true', holds: [] },
      origin: 'signoff',
      enqueuedAt: 0,
      wantedAt: 0,
      estimate: null
    }
  ],
  lastAdmissionAt: null,
  params: {}
};

describe('getPolicy', () => {
  it('returns the fit-fifo policy', () => {
    const policy = getPolicy('fit-fifo');
    expect(policy).toBe(fitFifo);
    expect(policy.name).toBe('fit-fifo');
    expect(policy.version).toBe(5);
    expect(Object.keys(policy.defaults)).toHaveLength(5);
  });

  it('returns the throughput policy', () => {
    expect(getPolicy('throughput')).toBe(throughput);
  });

  it('throws for an unknown name and lists the known names', () => {
    expect(() => getPolicy('nope')).toThrow(/nope.*fit-fifo/);
  });

  it.each(['toString', '__proto__', 'constructor', ''])('throws for %j', (name) => {
    expect(() => getPolicy(name)).toThrow(/fit-fifo/);
  });

  it('decides through the registry', () => {
    expect(getPolicy('fit-fifo').decide(input).admit).toBe('a');
  });
});
