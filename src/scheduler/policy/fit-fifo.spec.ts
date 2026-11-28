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
// budget = 100 GB x 0.6 = 60 GB; derived ceiling = max(2, floor(12 / 3)) = 4

const est = (peakBytes: number, durationMs: number): UnitEstimate => ({
  samples: 3,
  peakBytes,
  durationMs,
  soloDurationMs: null,
  cpuCores: null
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

const calm = { ...hot, pressureLevel: 1 } satisfies MachineSample;
// the load limit is brakeLoadPerCore (1.5) x 12 cores = 18
const loadInput = (loadAvg1: number) =>
  input({
    running: [running('r1')],
    waiting: [waiting('a')],
    sample: { ...calm, loadAvg1 }
  });

const four = ['r1', 'r2', 'r3', 'r4'].map((id) => running(id, { estimate: est(1 * GB, 1000) }));
const ceilingInput = input({
  running: four,
  waiting: [waiting('a', est(1 * GB, 1000)), waiting('b')]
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

const cases: PolicyInput[] = [
  input({ running: [running('r1')] }),
  input({
    waiting: [waiting('a', est(200 * GB, 1000)), waiting('b'), waiting('c')],
    sample: hot,
    lastAdmissionAt: NOW - 1
  }),
  input({
    running: [running('r1')],
    waiting: [waiting('a'), waiting('b')],
    sample: hot,
    lastAdmissionAt: NOW - 6500
  }),
  input({ running: [running('r1')], waiting: [waiting('a')], lastAdmissionAt: NOW - 8000 }),
  input({ running: [running('r1')], waiting: [waiting('a')], lastAdmissionAt: null }),
  input({ running: [running('r1')], waiting: [waiting('a'), waiting('b')], sample: hot }),
  loadInput(18.1),
  loadInput(18),
  ceilingInput,
  input({
    machine: { ...machine, cores: 6 },
    running: [
      running('r1', { estimate: est(1 * GB, 1000) }),
      running('r2', { estimate: est(1 * GB, 1000) })
    ],
    waiting: [waiting('a', est(1 * GB, 1000))]
  }),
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
    expect(fitFifo.version).toBe(1);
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

    it('step 2: empty machine admits the head whatever else holds', () => {
      expect(
        decide(
          input({
            waiting: [waiting('a', est(200 * GB, 1000)), waiting('b'), waiting('c')],
            sample: hot,
            lastAdmissionAt: NOW - 1
          })
        )
      ).toEqual({
        admit: 'a',
        braked: [],
        reasons: { b: { kind: 'ahead', units: 1 }, c: { kind: 'ahead', units: 2 } },
        recheckInMs: 5000
      });
    });

    it('step 3: settling, with a signal raised', () => {
      expect(
        decide(
          input({
            running: [running('r1')],
            waiting: [waiting('a'), waiting('b')],
            sample: hot,
            lastAdmissionAt: NOW - 6500
          })
        )
      ).toEqual({
        admit: null,
        braked: [],
        reasons: { a: { kind: 'settling', ms: 1500 }, b: { kind: 'settling', ms: 1500 } },
        recheckInMs: 1500
      });
    });

    it('step 3 boundary: exactly settleMs ago is settled', () => {
      const d = decide(
        input({ running: [running('r1')], waiting: [waiting('a')], lastAdmissionAt: NOW - 8000 })
      );
      expect(d.admit).toBe('a');
    });

    it('step 3: null lastAdmissionAt with a unit running passes over step 3', () => {
      expect(
        decide(input({ running: [running('r1')], waiting: [waiting('a')], lastAdmissionAt: null }))
      ).toEqual({ admit: 'a', braked: [], reasons: {}, recheckInMs: 5000 });
    });

    it('step 4: brake', () => {
      expect(
        decide(
          input({ running: [running('r1')], waiting: [waiting('a'), waiting('b')], sample: hot })
        )
      ).toEqual({
        admit: null,
        braked: ['pressure'],
        reasons: {
          a: { kind: 'brake', signals: ['pressure'] },
          b: { kind: 'brake', signals: ['pressure'] }
        },
        recheckInMs: 2000
      });
    });

    it('step 4: the load signal is judged against the machine cores', () => {
      expect(decide(loadInput(18.1))).toEqual({
        admit: null,
        braked: ['load'],
        reasons: { a: { kind: 'brake', signals: ['load'] } },
        recheckInMs: 2000
      });
      const atLimit = decide(loadInput(18));
      expect(atLimit.braked).toEqual([]);
      expect(atLimit.admit).toBe('a');
    });

    it('step 5: derived ceiling', () => {
      expect(decide(ceilingInput)).toEqual({
        admit: null,
        braked: [],
        reasons: {
          a: { kind: 'ceiling', running: 4, max: 4 },
          b: { kind: 'ceiling', running: 4, max: 4 }
        },
        recheckInMs: 5000
      });
    });

    it('step 5: a maxRunning that is not a number decides like a missing one', () => {
      const bad = { maxRunning: null } as unknown as Record<string, number>;
      const d = decide({ ...ceilingInput, params: bad });
      expect(d).toEqual(decide({ ...ceilingInput, params: {} }));
      expect(d).toEqual({
        admit: null,
        braked: [],
        reasons: {
          a: { kind: 'ceiling', running: 4, max: 4 },
          b: { kind: 'ceiling', running: 4, max: 4 }
        },
        recheckInMs: 5000
      });
    });

    it('step 5: a set maxRunning lowers the ceiling', () => {
      const d = decide(
        input({
          running: [running('r1', { estimate: est(1 * GB, 1000) })],
          waiting: [waiting('a', est(1 * GB, 1000))],
          params: { maxRunning: 1 }
        })
      );
      expect(d.admit).toBeNull();
      expect(d.reasons.a).toEqual({ kind: 'ceiling', running: 1, max: 1 });
    });

    it('step 5: a set maxRunning raises the ceiling', () => {
      expect(decide({ ...ceilingInput, params: { maxRunning: 5 } }).admit).toBe('a');
    });

    it('step 5: the ceiling follows the cores', () => {
      const d = decide(
        input({
          machine: { ...machine, cores: 6 },
          running: [
            running('r1', { estimate: est(1 * GB, 1000) }),
            running('r2', { estimate: est(1 * GB, 1000) })
          ],
          waiting: [waiting('a', est(1 * GB, 1000))]
        })
      );
      expect(d.reasons.a).toEqual({ kind: 'ceiling', running: 2, max: 2 });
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
        recheckInMs: 5000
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
            waiting: [waiting('a', est(31 * GB, 1000)), waiting('b', est(1 * GB, 1))]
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
        recheckInMs: 5000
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
          waiting: [waiting('a', est(31 * GB, 1000)), waiting('b', est(1 * GB, 1))]
        })
      );
      expect(d.admit).toBeNull();
      expect(d.reasons.b).toEqual({ kind: 'ahead', units: 1 });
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
