import { describe, expect, it } from 'vitest';
import { describeWait } from './wait.js';

describe('describeWait', () => {
  it('ahead', () => {
    expect(describeWait({ kind: 'ahead', units: 3 })).toBe('waiting behind 3 other unit(s)');
  });

  it('no-room, in gigabytes of 1000 with one decimal place', () => {
    expect(
      describeWait({ kind: 'no-room', neededBytes: 6_000_000_000, freeBytes: 2_340_000_000 })
    ).toBe('waiting for memory: needs 6.0 GB, 2.3 GB free');
  });

  it('no-cores, with one decimal place', () => {
    expect(describeWait({ kind: 'no-cores', neededCores: 8, freeCores: 3.24 })).toBe(
      'waiting for CPU: needs 8.0 cores, 3.2 free'
    );
  });

  it('ceiling', () => {
    expect(describeWait({ kind: 'ceiling', running: 5, max: 5 })).toBe(
      'waiting: 5 units already running (limit 5)'
    );
  });

  it('holds', () => {
    const heldBy = { repo: 'mindlace/chreode', label: 'test:e2e', variant: '' };
    expect(describeWait({ kind: 'holds', resource: 'port:4173', heldBy })).toBe(
      'waiting for port:4173, held by test:e2e in mindlace/chreode'
    );
  });

  it('exclusive, both roles', () => {
    expect(describeWait({ kind: 'exclusive', role: 'self', running: 2 })).toBe(
      'waiting for 2 running unit(s) to finish, to run alone'
    );
    expect(describeWait({ kind: 'exclusive', role: 'other', running: 1 })).toBe(
      'waiting while another unit runs alone'
    );
  });

  it('brake', () => {
    expect(describeWait({ kind: 'brake', signals: ['pressure', 'swap'] })).toBe(
      'waiting for the machine to recover (pressure, swap)'
    );
  });

  it('settling', () => {
    expect(describeWait({ kind: 'settling', ms: 8000 })).toBe('waiting for the machine to settle');
  });
});
