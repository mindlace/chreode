import { describe, expect, it } from 'vitest';
import { describeWait } from '../scheduler/contract/index.js';
import type { MachineSample, SchedulerStatus, UnitSpec } from '../scheduler/contract/index.js';
import { formatBytes, formatElapsed, formatStatus } from './format.js';

const now = 1_000_000_000_000;

const unit = (repo: string, label: string, cwd: string): UnitSpec => ({
  key: { repo, label, variant: 'default' },
  cwd,
  command: 'true',
  holds: []
});

const sample = (over: Partial<MachineSample> = {}): MachineSample => ({
  at: now,
  loadAvg1: 3.21,
  pressureLevel: 1,
  swapUsedBytes: 1_200_000_000,
  swapOutPages: null,
  compressorBytes: null,
  freeBytes: 3_100_000_000,
  kernelCpuMs: null,
  kernelCores: null,
  ...over
});

const base = (over: Partial<SchedulerStatus> = {}): SchedulerStatus => ({
  schedulerPid: 4242,
  chreodeVersion: '0.0.0',
  policy: 'fit-fifo',
  braked: [],
  sample: sample(),
  running: [],
  waiting: [],
  ...over
});

const FIRST_SAMPLE = [
  'scheduler pid 4242, policy fit-fifo, load 3.21, pressure normal, swap 1.2 GB, braked: swap, load',
  'running:',
  '  acme/widget test:unit (signoff, job 1a2b3c4d) 3m12s, 2.4 GB, /Users/me/widget',
  '  acme/widget unit (direct) 45s, unknown, /Users/me/widget-2',
  'waiting:',
  '  1. acme/other test:e2e (check, job 5e6f7a8b) 1h05m, waiting for memory: needs 6.0 GB, 3.1 GB free'
].join('\n');

const SECOND_SAMPLE = [
  'scheduler pid 4242, policy fit-fifo, no machine sample yet',
  'nothing running',
  'nothing waiting'
].join('\n');

describe('formatStatus', () => {
  it('formats the spec sample with a sample, a brake and units', () => {
    const status = base({
      braked: ['swap', 'load'],
      running: [
        {
          grantId: 'g1',
          unit: unit('acme/widget', 'test:unit', '/Users/me/widget'),
          origin: 'signoff',
          jobId: '1a2b3c4d',
          grantedAt: now - 192_000,
          footprintBytes: 2_400_000_000
        },
        {
          grantId: 'g2',
          unit: unit('acme/widget', 'unit', '/Users/me/widget-2'),
          origin: 'direct',
          jobId: null,
          grantedAt: now - 45_000,
          footprintBytes: null
        }
      ],
      waiting: [
        {
          requestId: 'r1',
          unit: unit('acme/other', 'test:e2e', '/Users/me/other'),
          origin: 'check',
          jobId: '5e6f7a8b',
          enqueuedAt: now - 3_900_000,
          reason: { kind: 'no-room', neededBytes: 6_000_000_000, freeBytes: 3_100_000_000 }
        }
      ]
    });
    expect(formatStatus(status, now)).toBe(FIRST_SAMPLE);
  });

  it('formats the spec sample with none of them', () => {
    expect(formatStatus(base({ sample: null }), now)).toBe(SECOND_SAMPLE);
  });

  it('shows a null swap as swap unknown', () => {
    const line = formatStatus(base({ sample: sample({ swapUsedBytes: null }) }), now).split(
      '\n'
    )[0];
    expect(line).toContain(', swap unknown');
  });

  it('ends after swap when braked is empty', () => {
    const line = formatStatus(base(), now).split('\n')[0];
    expect(line.endsWith(', swap 1.2 GB')).toBe(true);
  });

  it('ends after no machine sample yet with a brake', () => {
    const line = formatStatus(base({ sample: null, braked: ['kernel'] }), now).split('\n')[0];
    expect(line).toBe('scheduler pid 4242, policy fit-fifo, no machine sample yet, braked: kernel');
  });

  it('maps pressure levels 1, 2, 4 to normal, warning, critical', () => {
    const pressure = (level: 1 | 2 | 4): string =>
      formatStatus(base({ sample: sample({ pressureLevel: level }) }), now).split('\n')[0];
    expect(pressure(1)).toContain('pressure normal');
    expect(pressure(2)).toContain('pressure warning');
    expect(pressure(4)).toContain('pressure critical');
  });

  it('writes the waiting reason with describeWait', () => {
    const reason = { kind: 'ahead', units: 2 } as const;
    const out = formatStatus(
      base({
        waiting: [
          {
            requestId: 'r1',
            unit: unit('a/b', 'x', '/x'),
            origin: 'run',
            jobId: null,
            enqueuedAt: now,
            reason
          }
        ]
      }),
      now
    );
    expect(out.endsWith(`, ${describeWait(reason)}`)).toBe(true);
    expect(out).toContain('  1. a/b x (run) 0s, ');
  });

  it('numbers several waiting units 1..n in the order the scheduler sent them', () => {
    const reason = { kind: 'ahead', units: 1 } as const;
    const wait = (id: string, repo: string, label: string, enqueuedAt: number) => ({
      requestId: id,
      unit: unit(repo, label, '/x'),
      origin: 'run' as const,
      jobId: null,
      enqueuedAt,
      reason
    });
    // Neither alphabetical by repo/label nor ascending/descending by enqueuedAt.
    const out = formatStatus(
      base({
        waiting: [
          wait('r1', 'm/mid', 'b', now - 60_000),
          wait('r2', 'z/last', 'a', now - 120_000),
          wait('r3', 'a/first', 'c', now - 10_000)
        ]
      }),
      now
    );
    const all = out.split('\n');
    const lines = all.slice(all.indexOf('waiting:') + 1);
    const why = describeWait(reason);
    expect(lines).toEqual([
      `  1. m/mid b (run) 1m00s, ${why}`,
      `  2. z/last a (run) 2m00s, ${why}`,
      `  3. a/first c (run) 10s, ${why}`
    ]);
  });

  it('prints future timestamps as 0s elapsed', () => {
    const out = formatStatus(
      base({
        running: [
          {
            grantId: 'g1',
            unit: unit('a/b', 'run', '/r'),
            origin: 'direct',
            jobId: null,
            grantedAt: now + 5_000,
            footprintBytes: null
          }
        ],
        waiting: [
          {
            requestId: 'r1',
            unit: unit('c/d', 'wait', '/w'),
            origin: 'run',
            jobId: null,
            enqueuedAt: now + 5_000,
            reason: { kind: 'ahead', units: 1 }
          }
        ]
      }),
      now
    );
    expect(out).toContain('  a/b run (direct) 0s, unknown, /r');
    expect(out).toContain('  1. c/d wait (run) 0s, ');
  });
});

describe('formatElapsed', () => {
  it.each([
    [0, '0s'],
    [-5000, '0s'],
    [45_999, '45s'],
    [192_000, '3m12s'],
    [3_900_000, '1h05m'],
    [183_600_000, '2d03h']
  ])('%i ms is %s', (ms, expected) => {
    expect(formatElapsed(ms)).toBe(expected);
  });
});

describe('formatBytes', () => {
  it.each([
    [null, 'unknown'],
    [2_400_000_000, '2.4 GB'],
    [0, '0.0 GB']
  ])('%s is %s', (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });
});
