import { describe, expect, it } from 'vitest';
import type {
  MachineInfo,
  MachineSample,
  PolicyDecision,
  PolicyInput,
  RunningUnit,
  UnitEstimate,
  UnitSpec,
  WaitingUnit
} from '../contract/index.js';
import { THROUGHPUT_DEFAULTS } from './params.js';
import { throughput } from './throughput.js';

const GB = 1e9;
const NOW = 1_000_000;
const LIMIT = 300_000;
// A memory budget of 80 GB x 0.75 = 60 GB.
const machine: MachineInfo = { platform: 'darwin', cores: 12, totalMemBytes: 80 * GB };

const est = (gb: number, durationMs = 60_000, peakCores = 1): UnitEstimate => ({
  samples: 3,
  peakBytes: gb * GB,
  durationMs,
  soloDurationMs: null,
  cpuCores: null,
  peakCores
});
const spec = (label: string, cwd = '/'): UnitSpec => ({
  key: { repo: 'r', label, variant: '' },
  cwd,
  command: 'true'
});
const waiting = (id: string, over: Partial<WaitingUnit> = {}): WaitingUnit => ({
  id,
  unit: spec(id),
  origin: 'signoff',
  enqueuedAt: 0,
  wantedAt: 0,
  worktree: '/a',
  noRoomSince: null,
  estimate: est(1),
  ...over
});
const running = (grantId: string, over: Partial<RunningUnit> = {}): RunningUnit => ({
  grantId,
  unit: spec(grantId),
  origin: 'signoff',
  grantedAt: NOW,
  exclusive: false,
  estimate: est(1),
  tree: null,
  worktree: '/a',
  ...over
});
const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  now: NOW,
  machine,
  sample: null,
  previousSample: null,
  running: [],
  waiting: [],
  lastAdmissionAt: NOW,
  params: {},
  ...over
});
const decide = (over: Partial<PolicyInput>): PolicyDecision => throughput.decide(input(over));
const critical: MachineSample = {
  at: NOW,
  loadAvg1: 99,
  pressureLevel: 4,
  swapUsedBytes: 0,
  swapOutPages: 0,
  compressorBytes: 0,
  freeBytes: 0,
  kernelCpuMs: 0,
  kernelCores: 0
};
const thrashing = { sample: critical, thrashingSince: NOW - 60_000 };

/** Asks again after each admission, as the scheduler does, and gives the order of the starts. */
function starts(over: Partial<PolicyInput>): string[] {
  const world = input(over);
  const started: string[] = [];
  for (;;) {
    const { admit } = throughput.decide(world);
    if (admit === null) return started;
    started.push(admit);
    const { unit, origin, estimate, worktree } = world.waiting.find((w) => w.id === admit)!;
    world.running = [...world.running, running(admit, { unit, origin, estimate, worktree })];
    world.waiting = world.waiting.filter((w) => w.id !== admit);
  }
}

describe('throughput', () => {
  it('identifies itself', () => {
    expect([throughput.name, throughput.version]).toEqual(['throughput', 2]);
    expect(throughput.defaults).toEqual(THROUGHPUT_DEFAULTS);
  });

  it('admits nothing when nothing waits', () => {
    expect(decide({ running: [running('r')] })).toEqual({
      admit: null,
      braked: [],
      reasons: {},
      recheckInMs: 5000
    });
  });

  it('expects a stopped step to need at least what it had reached', () => {
    const decide = (over: Partial<PolicyInput>) => throughput.decide(input(over)).admit;
    expect(
      decide({ running: [running('r')], waiting: [waiting('w', { minBytes: 60 * GB })] })
    ).toBe(null);
    expect(
      decide({ running: [running('r', { minBytes: 60 * GB })], waiting: [waiting('w')] })
    ).toBe(null);
    const small = { minBytes: 1, estimate: est(59) };
    expect(decide({ running: [running('r')], waiting: [waiting('w', small)] })).toBe('w');
  });

  describe('the promises', () => {
    it('an empty machine never waits', () => {
      const d = decide({
        ...thrashing,
        waiting: [waiting('a', { estimate: est(500) }), waiting('b', { estimate: est(1, 1) })]
      });
      expect(d).toEqual({
        admit: 'a',
        braked: [],
        reasons: { b: { kind: 'ahead', units: 1 } },
        recheckInMs: 0,
        cores: 12
      });
    });

    it('every wait has a real reason', () => {
      const waits = [
        waiting('big', { estimate: est(60, 9000) }),
        waiting('next', { estimate: est(1, 8000) }),
        waiting('last', { estimate: est(1, 7000) })
      ];
      const noRoom = { kind: 'no-room', neededBytes: 60 * GB, freeBytes: 59 * GB };
      expect(decide({ running: [running('r')], waiting: waits })).toEqual({
        admit: 'next',
        braked: [],
        reasons: { big: noRoom, last: { kind: 'ahead', units: 2 } },
        recheckInMs: 0,
        cores: 11
      });
      expect(decide({ running: [running('r', { liveCores: 11 })], waiting: waits })).toEqual({
        admit: null,
        braked: [],
        reasons: {
          big: noRoom,
          next: { kind: 'no-cores', neededCores: 1, freeCores: 1 },
          last: { kind: 'ahead', units: 2 }
        },
        recheckInMs: 5000
      });
      const brake = { kind: 'brake', signals: ['pressure'] };
      expect(decide({ ...thrashing, running: [running('r')], waiting: waits })).toEqual({
        admit: null,
        braked: ['pressure'],
        reasons: { big: brake, next: brake, last: brake },
        recheckInMs: 2000
      });
    });

    it('a lone worktree gets everything that fits', () => {
      const ten = Array.from({ length: 10 }, (_, i) => waiting(`w${i}`, { estimate: est(10) }));
      expect(starts({ waiting: ten })).toHaveLength(6);
      const small = Array.from({ length: 20 }, (_, i) => waiting(`w${i}`));
      expect(starts({ waiting: small })).toHaveLength(11);
    });

    it('CPU used by other programs delays nothing', () => {
      const sample = { ...critical, pressureLevel: 1 as const, busyCores: 12 };
      expect(decide({ sample, running: [running('r')], waiting: [waiting('w')] }).admit).toBe('w');
    });
  });

  describe('sharing between worktrees', () => {
    const b = (id: string, over: Partial<WaitingUnit> = {}) =>
      waiting(id, { worktree: '/b', ...over });

    it('serves the worktree with the smaller share, whichever resource it uses most', () => {
      const waits = [waiting('a'), b('b')];
      const beside = (mine: Partial<RunningUnit>, other: Partial<RunningUnit>) =>
        decide({
          running: [running('r1', mine), running('r2', { worktree: '/b', ...other })],
          waiting: waits
        }).admit;
      expect(beside({ estimate: est(20) }, { estimate: est(10) })).toBe('b');
      expect(beside({ liveCores: 1 }, { liveCores: 6 })).toBe('a');
      // 30 of 60 GB is more than 4 of 12 cores.
      expect(beside({ estimate: est(30) }, { liveCores: 4 })).toBe('b');
    });

    it('counts a unit just started by what it is expected to need, so turns alternate', () => {
      const waits = [waiting('a1'), waiting('a2'), b('b1'), b('b2')];
      expect(starts({ waiting: waits })).toEqual(['a1', 'b1', 'a2', 'b2']);
      // With no history that is the assumed memory.
      const unknown = { estimate: null };
      const known = running('r1', { worktree: '/b', estimate: est(5.9) });
      expect(
        decide({ running: [running('r2', unknown), known], waiting: [waiting('a'), b('b')] }).admit
      ).toBe('b');
    });

    it('gives a tie to the worktree whose oldest want is oldest', () => {
      const first = b('b1', { wantedAt: 9, estimate: est(1, 90_000) });
      const waits = [waiting('a', { wantedAt: 5 }), first, b('b2', { wantedAt: 4 })];
      expect(decide({ waiting: waits }).admit).toBe('b1');
    });

    it('takes the directory of a unit that names no worktree', () => {
      const old = { worktree: undefined, unit: spec('x', '/b') };
      const d = decide({
        running: [running('r', old)],
        waiting: [waiting('o', old), waiting('a')]
      });
      expect(d.admit).toBe('a');
      expect(
        decide({ running: [running('r')], waiting: [waiting('a'), waiting('o', old)] }).admit
      ).toBe('o');
    });
  });

  describe('the order within a worktree', () => {
    it('a single command goes before steps, oldest first', () => {
      const waits = [
        waiting('step', { estimate: null }),
        waiting('burn', { origin: 'burn-in' }),
        waiting('late', { origin: 'run', wantedAt: 2, estimate: est(1, 9_000_000) }),
        waiting('early', { origin: 'direct', wantedAt: 1, estimate: est(1, 1) })
      ];
      expect(starts({ waiting: waits })).toEqual(['early', 'late', 'step', 'burn']);
    });

    it('the longest step goes first, and one with no history before it', () => {
      const waits = [
        waiting('short', { estimate: est(1, 1000) }),
        waiting('long', { estimate: est(1, 9000) }),
        waiting('new2', { estimate: null, wantedAt: 2 }),
        waiting('new1', { estimate: null, wantedAt: 1 }),
        waiting('long-older', { estimate: est(1, 9000), wantedAt: -1 })
      ];
      const order = ['new1', 'new2', 'long-older', 'long', 'short'];
      expect(starts({ waiting: waits })).toEqual(order);
    });
  });

  describe('a unit that does not fit', () => {
    const r = [running('r', { estimate: est(30) })];
    const big = (heldMs: number | null, id = 'big') =>
      waiting(id, {
        estimate: est(31, 9_000_000),
        noRoomSince: heldMs === null ? null : NOW - heldMs
      });
    // Past durations only order, so how long a unit should take never keeps it from passing.
    const long = waiting('long', { estimate: est(1, 8_000_000) });

    it('lets others pass, for five minutes', () => {
      for (const held of [null, 0, LIMIT - 1]) {
        expect(decide({ running: r, waiting: [big(held), long] }).admit).toBe('long');
      }
      expect(decide({ running: r, waiting: [long, big(LIMIT)] })).toEqual({
        admit: null,
        braked: [],
        reasons: {
          big: { kind: 'no-room', neededBytes: 31 * GB, freeBytes: 30 * GB },
          long: { kind: 'ahead', units: 1 }
        },
        recheckInMs: 5000
      });
    });

    it('starts before all others as soon as it fits, and then they follow', () => {
      const other = waiting('other', { worktree: '/b', origin: 'run' });
      const waits = [other, long, big(LIMIT)];
      const room = [running('r', { estimate: est(29) })];
      expect(starts({ running: room, waiting: waits })).toEqual(['big']);
      const full = [running('r', { liveCores: 12 })];
      expect(decide({ running: full, waiting: waits }).reasons).toEqual({
        big: { kind: 'no-cores', neededCores: 1, freeCores: 0 },
        other: { kind: 'ahead', units: 1 },
        long: { kind: 'ahead', units: 2 }
      });
    });

    it('takes the machine when it empties, whatever else is first in the order', () => {
      const stream = waiting('single', { origin: 'run' });
      const huge = { ...big(LIMIT), estimate: est(500) };
      expect(decide({ waiting: [stream, huge] }).admit).toBe('big');
    });

    it('one claim at a time, the longest held', () => {
      const waits = [big(LIMIT, 'later'), big(LIMIT + 1, 'first'), long];
      expect(decide({ running: r, waiting: waits }).admit).toBeNull();
      const fits = [running('r', { estimate: est(29) })];
      expect(decide({ running: fits, waiting: waits }).admit).toBe('first');
    });

    it('counts as the whole budget when it is larger', () => {
      const waits = [waiting('huge', { estimate: est(500) })];
      expect(decide({ running: [running('r')], waiting: waits }).reasons.huge).toEqual({
        kind: 'no-room',
        neededBytes: 60 * GB,
        freeBytes: 59 * GB
      });
    });

    it('follows passLimitMs', () => {
      const params = { passLimitMs: 10 };
      expect(decide({ params, running: r, waiting: [big(9), long] }).admit).toBe('long');
      expect(decide({ params, running: r, waiting: [big(10), long] }).admit).toBeNull();
    });
  });

  describe('cores', () => {
    const wide = (id: string, cores: number, over: Partial<WaitingUnit> = {}) =>
      waiting(id, { estimate: est(1, 9000, cores), ...over });
    const busy = (liveCores: number, peakCores: number, ageMs: number) =>
      running('r', { liveCores, estimate: est(1, 9000, peakCores), grantedAt: NOW - ageMs });

    it('starts a unit only when the cores it used before are free; one that fits may pass', () => {
      const r = [busy(4, 4, 60_000)];
      expect(decide({ running: r, waiting: [wide('w', 8)] }).admit).toBe('w');
      const d = decide({ running: r, waiting: [wide('w', 8.1), waiting('small')] });
      expect(d.admit).toBe('small');
      expect(d.reasons).toEqual({ w: { kind: 'no-cores', neededCores: 8.1, freeCores: 8 } });
    });

    it('counts a unit as its past peak for 30 seconds, then as what it uses', () => {
      const admit = (ageMs: number) =>
        decide({ running: [busy(1, 9, ageMs)], waiting: [wide('w', 6)] }).admit;
      expect([admit(0), admit(29_999), admit(30_000)]).toEqual([null, null, 'w']);
    });

    it('starts a unit that uses every core beside one light unit', () => {
      expect(decide({ running: [busy(1, 1, 60_000)], waiting: [wide('w', 12)] }).admit).toBe('w');
    });

    it('lets others pass a unit that waits for cores, for five minutes', () => {
      const given = (heldMs: number) => ({
        running: [busy(4, 4, 60_000)],
        waiting: [wide('w', 10, { noRoomSince: NOW - heldMs }), waiting('small')]
      });
      expect(decide(given(LIMIT - 1)).admit).toBe('small');
      expect(decide(given(LIMIT)).admit).toBeNull();
    });
  });

  it('does not change its input', () => {
    const given = input({
      running: [running('r')],
      waiting: [waiting('a'), waiting('b', { origin: 'run' }), waiting('c', { estimate: null })]
    });
    const before = structuredClone(given);
    expect(throughput.decide(given).admit).toBe('b');
    expect(given).toEqual(before);
  });
});
