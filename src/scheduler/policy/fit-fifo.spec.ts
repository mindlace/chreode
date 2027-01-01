import { describe, expect, it } from 'vitest';
import type {
  MachineInfo,
  MachineSample,
  PolicyDecision,
  PolicyInput,
  RunningUnit,
  TreeSample,
  UnitEstimate,
  WaitingUnit
} from '../contract/index.js';
import { fitFifo } from './fit-fifo.js';
import { DEFAULTS } from './params.js';

const GB = 1e9;
const NOW = 100_000;
const machine: MachineInfo = { platform: 'darwin', cores: 12, totalMemBytes: 100 * GB };
// memory budget = 100 GB x 0.6 = 60 GB; est() used 1 core, so memory alone decides unless a case says

const est = (peakBytes: number, durationMs: number): UnitEstimate => ({
  samples: 3,
  peakBytes,
  durationMs,
  soloDurationMs: null,
  cpuCores: null,
  peakCores: 1
});

function waiting(id: string, estimate: UnitEstimate | null = null): WaitingUnit {
  return {
    id,
    unit: { key: { repo: 'r', label: id, variant: '' }, cwd: '/', command: 'true', holds: [] },
    origin: 'signoff',
    enqueuedAt: 0,
    wantedAt: 0,
    estimate
  };
}

function running(grantId: string, over: Partial<RunningUnit> = {}): RunningUnit {
  return {
    grantId,
    unit: {
      key: { repo: 'r', label: grantId, variant: '' },
      cwd: '/',
      command: 'true',
      holds: []
    },
    origin: 'signoff',
    grantedAt: NOW,
    exclusive: false,
    estimate: null,
    tree: null,
    ...over
  };
}

function tree(grantId: string, over: Partial<TreeSample>): TreeSample {
  return {
    grantId,
    at: NOW,
    processes: 1,
    rssBytes: 0,
    footprintBytes: null,
    cpuMs: null,
    ...over
  };
}

function input(over: Partial<PolicyInput> = {}): PolicyInput {
  return {
    now: NOW,
    machine,
    sample: null,
    previousSample: null,
    running: [],
    waiting: [],
    lastAdmissionAt: 0,
    params: {},
    ...over
  };
}

const hot = {
  at: NOW,
  loadAvg1: 1,
  pressureLevel: 4,
  swapUsedBytes: 0,
  swapOutPages: 0,
  compressorBytes: 0,
  freeBytes: 0,
  kernelCpuMs: 0,
  kernelCores: 0
} satisfies MachineSample;

/** Critical memory pressure for `ms`, beside one running unit. */
const thrashInput = (ms: number | null, over: Partial<PolicyInput> = {}) =>
  input({
    running: [running('r1')],
    waiting: [waiting('a'), waiting('b')],
    sample: hot,
    thrashingSince: ms === null ? null : NOW - ms,
    ...over
  });

const backfillRunning = [
  running('r1', { grantedAt: NOW - 10_000, estimate: est(20 * GB, 60_000) }),
  running('r2', { grantedAt: NOW, estimate: est(10 * GB, 600_000) })
];
const backfillInput = input({
  running: backfillRunning,
  waiting: [
    waiting('a', est(31 * GB, 1000)), // head, does not fit
    waiting('b'), // no estimate
    waiting('c', est(31 * GB, 1000)), // too big
    waiting('d', est(1 * GB, 50_001)), // would end 1 ms after the earliest end
    waiting('e', est(1 * GB, 50_000)), // ends exactly at the earliest end: qualifies
    waiting('f', est(1 * GB, 1)) // also qualifies, but e is first
  ]
});
const noRoomA = { kind: 'no-room', neededBytes: 31 * GB, freeBytes: 30 * GB } as const;

const unknownHeadInput = (peak: number) =>
  input({ running: [running('r1')], waiting: [waiting('a', est(peak, 1000))] });

const liveRssInput = (peak: number) =>
  input({
    running: [
      running('r1', {
        estimate: est(20 * GB, 60_000),
        tree: tree('r1', { rssBytes: 30 * GB })
      })
    ],
    waiting: [waiting('a', est(peak, 1000))]
  });

const fifteen: MachineInfo = { ...machine, cores: 15 };
const cpuEst = (peakCores: number | null): UnitEstimate => ({ ...est(1 * GB, 60_000), peakCores });
/** A head of 11 cores beside one unit; `live` is what that unit uses now. */
const besideInput = (
  live: number | null,
  estimate: UnitEstimate | null = cpuEst(11),
  behind: WaitingUnit[] = []
): PolicyInput =>
  input({
    machine: fifteen,
    running: [running('r1', { estimate, liveCores: live })],
    waiting: [waiting('a', cpuEst(11)), ...behind]
  });
const sixSmall = input({
  machine: fifteen,
  running: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map((id) =>
    running(id, { estimate: est(1 * GB, 1000), liveCores: 0.5 })
  ),
  waiting: [waiting('a', est(1 * GB, 1000))],
  lastAdmissionAt: NOW - 1
});
const emptyHot = input({
  machine: fifteen,
  waiting: [waiting('a', est(100 * GB, 1000)), waiting('b'), waiting('c')],
  sample: { ...hot, busyCores: 15 },
  thrashingSince: NOW - 60_000,
  lastAdmissionAt: NOW - 1
});

const cases: PolicyInput[] = [
  emptyHot,
  sixSmall,
  besideInput(2),
  besideInput(14),
  besideInput(null),
  besideInput(null, null),
  input({ running: [running('r1')] }),
  input({ running: [running('r1')], waiting: [waiting('a')], lastAdmissionAt: null }),
  thrashInput(10_000),
  thrashInput(9_999),
  input({
    running: [running('r1', { estimate: est(20 * GB, 60_000) })],
    waiting: [waiting('a', est(40 * GB, 1000)), waiting('b')]
  }),
  unknownHeadInput(54 * GB),
  unknownHeadInput(54 * GB + 1),
  input({
    running: [running('r1', { estimate: est(55 * GB, 60_000) })],
    waiting: [waiting('a')]
  }),
  input({
    running: [running('r1', { tree: tree('r1', { footprintBytes: 30 * GB }) })],
    waiting: [waiting('a', est(31 * GB, 1000)), waiting('b', est(1 * GB, 1))]
  }),
  backfillInput,
  input({
    running: backfillRunning,
    waiting: backfillInput.waiting.filter((w) => w.id !== 'e' && w.id !== 'f')
  }),
  input({
    running: [running('r1', { grantedAt: NOW - 90_000, estimate: est(30 * GB, 60_000) })],
    waiting: [waiting('a', est(31 * GB, 1000)), waiting('b', est(1 * GB, 1))]
  }),
  input({
    running: [
      running('r1', {
        estimate: est(20 * GB, 60_000),
        tree: tree('r1', { footprintBytes: 70 * GB, rssBytes: 1 * GB })
      })
    ],
    waiting: [waiting('a', est(1 * GB, 1000))]
  }),
  liveRssInput(30 * GB),
  liveRssInput(30 * GB + 1),
  input({
    running: [
      running('r1', {
        estimate: est(20 * GB, 60_000),
        tree: tree('r1', { footprintBytes: 1 * GB })
      })
    ],
    waiting: [waiting('a', est(40 * GB + 1, 1000))]
  })
];

describe('fitFifo', () => {
  it('identifies itself', () => {
    expect(fitFifo.name).toBe('fit-fifo');
    expect(fitFifo.version).toBe(5);
    expect(fitFifo.defaults).toEqual(DEFAULTS);
  });

  describe('decide', () => {
    const decide = (i: PolicyInput): PolicyDecision => fitFifo.decide(i);

    it('step 1: nothing waiting admits nothing', () => {
      expect(decide(input({ running: [running('r1')] }))).toEqual({
        admit: null,
        braked: [],
        reasons: {},
        recheckInMs: 5000
      });
    });

    it('starts the head of an empty machine whatever the sample shows', () => {
      expect(decide(emptyHot)).toEqual({
        admit: 'a',
        braked: [],
        reasons: { b: { kind: 'ahead', units: 1 }, c: { kind: 'ahead', units: 2 } },
        recheckInMs: 0,
        cores: 15
      });
    });

    it('starts beside others with no pause and no limit on their number', () => {
      expect(decide(sixSmall)).toEqual({
        admit: 'a',
        braked: [],
        reasons: {},
        recheckInMs: 0,
        cores: 12
      });
    });

    it('brakes after ten seconds of thrashing', () => {
      expect(decide(thrashInput(10_000))).toEqual({
        admit: null,
        braked: ['pressure'],
        reasons: {
          a: { kind: 'brake', signals: ['pressure'] },
          b: { kind: 'brake', signals: ['pressure'] }
        },
        recheckInMs: 2000
      });
    });

    it('does not brake for a moment of pressure', () => {
      for (const d of [decide(thrashInput(9_999)), decide(thrashInput(null))]) {
        expect(d.braked).toEqual([]);
        expect(d.admit).toBe('a');
      }
    });

    it('follows brakeAfterMs', () => {
      expect(decide(thrashInput(500, { params: { brakeAfterMs: 500 } })).braked).toEqual([
        'pressure'
      ]);
    });

    it('does not brake on a sample more than ten seconds old', () => {
      const at = (ms: number) => thrashInput(60_000, { sample: { ...hot, at: NOW - ms } });
      expect(decide(at(10_000)).braked).toEqual(['pressure']);
      expect(decide(at(10_001)).admit).toBe('a');
    });

    it('step 6: the head fits exactly', () => {
      expect(
        decide(
          input({
            running: [running('r1', { estimate: est(20 * GB, 60_000) })],
            waiting: [waiting('a', est(40 * GB, 1000)), waiting('b')]
          })
        )
      ).toEqual({
        admit: 'a',
        braked: [],
        reasons: { b: { kind: 'ahead', units: 1 } },
        recheckInMs: 0,
        cores: 11
      });
    });

    it('step 6: unknown units count as unknownBytes, running and waiting', () => {
      expect(decide(unknownHeadInput(54 * GB)).admit).toBe('a');
      const d = decide(unknownHeadInput(54 * GB + 1));
      expect(d.admit).toBeNull();
      expect(d.reasons.a).toEqual({
        kind: 'no-room',
        neededBytes: 54 * GB + 1,
        freeBytes: 54 * GB
      });
    });

    it('step 6: a head with no estimate needs unknownBytes', () => {
      const d = decide(
        input({
          running: [running('r1', { estimate: est(55 * GB, 60_000) })],
          waiting: [waiting('a')]
        })
      );
      expect(d.reasons.a).toEqual({ kind: 'no-room', neededBytes: 6 * GB, freeBytes: 5 * GB });
    });

    it('step 7: no running unit has an estimate', () => {
      expect(
        decide(
          input({
            running: [running('r1', { tree: tree('r1', { footprintBytes: 30 * GB }) })],
            waiting: [waiting('a', est(31 * GB, 1000)), waiting('b', est(1 * GB, 30_001))]
          })
        )
      ).toEqual({
        admit: null,
        braked: [],
        reasons: { a: noRoomA, b: { kind: 'ahead', units: 1 } },
        recheckInMs: 5000
      });
    });

    it('step 8: backfill admits the first qualifying unit', () => {
      expect(decide(backfillInput)).toEqual({
        admit: 'e',
        braked: [],
        reasons: {
          a: noRoomA,
          b: { kind: 'ahead', units: 1 },
          c: { kind: 'ahead', units: 2 },
          d: { kind: 'ahead', units: 3 },
          f: { kind: 'ahead', units: 5 }
        },
        recheckInMs: 0,
        cores: 10
      });
    });

    it('step 9: nothing qualifies', () => {
      const d = decide(
        input({
          running: backfillRunning,
          waiting: backfillInput.waiting.filter((w) => w.id !== 'e' && w.id !== 'f')
        })
      );
      expect(d.admit).toBeNull();
      expect(d.reasons).toEqual({
        a: noRoomA,
        b: { kind: 'ahead', units: 1 },
        c: { kind: 'ahead', units: 2 },
        d: { kind: 'ahead', units: 3 }
      });
    });

    it('backfill: a running unit past its estimated end', () => {
      const d = decide(
        input({
          running: [running('r1', { grantedAt: NOW - 90_000, estimate: est(30 * GB, 60_000) })],
          waiting: [waiting('a', est(31 * GB, 1000)), waiting('b', est(1 * GB, 30_001))]
        })
      );
      expect(d.admit).toBeNull();
      expect(d.reasons.b).toEqual({ kind: 'ahead', units: 1 });
    });

    describe('a short unit behind a head that does not fit', () => {
      const overrun = running('r1', { grantedAt: NOW - 90_000, estimate: est(30 * GB, 60_000) });
      const head = waiting('a', est(31 * GB, 1000));
      const short = waiting('b', est(1 * GB, 30_000));

      it('passes while long work holds the head back, whatever that work was due to end', () => {
        expect(decide(input({ running: [overrun], waiting: [head, short] })).admit).toBe('b');
        const unknown = running('r1', { tree: tree('r1', { footprintBytes: 30 * GB }) });
        expect(decide(input({ running: [unknown], waiting: [head, short] })).admit).toBe('b');
      });

      it('does not pass when it does not fit itself', () => {
        const big = waiting('b', est(31 * GB, 1000));
        expect(decide(input({ running: [overrun], waiting: [head, big] })).admit).toBeNull();
      });

      it('does not pass once only short units hold the head back, so they cannot starve it', () => {
        const long = running('r1', { estimate: est(28 * GB, 600_000) });
        const passed = running('r2', {
          grantedAt: NOW - 29_000,
          estimate: est(2 * GB, 30_000)
        });
        expect(decide(input({ running: [long, passed], waiting: [head, short] })).admit).toBeNull();
      });

      it('follows shortUnitMs', () => {
        const params = { shortUnitMs: 0 };
        const d = decide(input({ running: [overrun], waiting: [head, short], params }));
        expect(d.admit).toBeNull();
      });
    });

    it('live footprint above the estimate reduces the room, floored at zero in the reason', () => {
      const d = decide(
        input({
          running: [
            running('r1', {
              estimate: est(20 * GB, 60_000),
              tree: tree('r1', { footprintBytes: 70 * GB, rssBytes: 1 * GB })
            })
          ],
          waiting: [waiting('a', est(1 * GB, 1000))]
        })
      );
      expect(d.admit).toBeNull();
      expect(d.reasons.a).toEqual({ kind: 'no-room', neededBytes: 1 * GB, freeBytes: 0 });
    });

    it('live size falls back to rssBytes when the footprint is null', () => {
      expect(decide(liveRssInput(30 * GB)).admit).toBe('a');
      expect(decide(liveRssInput(30 * GB + 1)).admit).toBeNull();
    });

    it('an estimate above the live size still counts in full', () => {
      const d = decide(
        input({
          running: [
            running('r1', {
              estimate: est(20 * GB, 60_000),
              tree: tree('r1', { footprintBytes: 1 * GB })
            })
          ],
          waiting: [waiting('a', est(40 * GB + 1, 1000))]
        })
      );
      expect(d.admit).toBeNull();
    });
  });

  describe('the cores', () => {
    const decide = (i: PolicyInput): PolicyDecision => fitFifo.decide(i);
    const noCores = (freeCores: number) => ({ kind: 'no-cores', neededCores: 1, freeCores });

    it('counts the cores running units use now, not their past peak', () => {
      expect(decide(besideInput(2)).admit).toBe('a');
    });

    it('waits while its own units use all but one of the cores', () => {
      expect(decide(besideInput(14, cpuEst(1), [waiting('b', est(1 * GB, 1))]))).toEqual({
        admit: null,
        braked: [],
        reasons: { a: noCores(1), b: { kind: 'ahead', units: 1 } },
        recheckInMs: 5000
      });
      expect(decide(besideInput(13.9)).admit).toBe('a');
      expect(decide(besideInput(16)).reasons.a).toEqual(noCores(0));
    });

    it('counts a unit not yet read as its past peak, or 1 with no history', () => {
      expect(decide(besideInput(null)).cores).toBe(7);
      expect(decide(besideInput(null, cpuEst(3))).cores).toBe(12);
      expect(decide(besideInput(null, cpuEst(14))).reasons.a).toEqual(noCores(1));
      expect(decide(besideInput(null, null)).cores).toBe(14);
      expect(decide(besideInput(null, cpuEst(null))).cores).toBe(14);
    });

    it('offers the free cores or half the machine, whichever is more', () => {
      expect(decide(besideInput(2)).cores).toBe(13);
      expect(decide(besideInput(12)).cores).toBe(7);
    });

    it('names memory when neither memory nor cores are free', () => {
      const i = { ...besideInput(14), waiting: [waiting('a', est(90 * GB, 1000))] };
      expect(decide(i).reasons.a).toEqual({
        kind: 'no-room',
        neededBytes: 90 * GB,
        freeBytes: 59 * GB
      });
    });

    it('lets no unit pass a head held for memory while the cores are in use', () => {
      const i = besideInput(14, { ...cpuEst(1), durationMs: 600_000 });
      const waits = [waiting('a', est(90 * GB, 1000)), waiting('b', est(1 * GB, 1))];
      expect(decide({ ...i, waiting: waits }).admit).toBeNull();
      i.running[0]!.liveCores = 2;
      expect(decide({ ...i, waiting: waits }).admit).toBe('b');
    });
  });

  describe('properties', () => {
    it.each(cases)('an empty params object decides like the explicit defaults', (c) => {
      expect(fitFifo.decide({ ...c, params: {} })).toEqual(
        fitFifo.decide({ ...c, params: { ...DEFAULTS } })
      );
    });

    it.each(cases)('decide is pure', (c) => {
      const before = structuredClone(c);
      const first = fitFifo.decide(c);
      const second = fitFifo.decide(c);
      expect(second).toEqual(first);
      expect(c).toEqual(before);
    });
  });
});
