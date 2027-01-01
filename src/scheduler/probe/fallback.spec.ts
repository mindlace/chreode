import { describe, expect, it, vi } from 'vitest';
import type { ProbeDeps } from './deps.js';
import { fallbackProbe } from './fallback.js';

const PS = `    1     0     1   7824  88:05.00
  229 95979   229  42512   0:32.10
  612     1   612  61072 530:01.17
58939 58260 58939   9504   0:01.76
58958 58939 58939  32256   4:29.64
58959 58958 58939   8144   1:07.53
`;

const root = { grantId: 'g1', rootPid: 58939, pgid: 58939 };
const OS = {
  loadavg: () => [9.5, 0, 0],
  freemem: () => 123_456,
  cpus: () => [],
  availableParallelism: () => 1
};

/** One core, busy 500 ms more and idle 500 ms more at each reading than at the one before. */
function halfBusyCpus() {
  let n = 0;
  return () => {
    n += 1;
    return [{ times: { user: n * 500, nice: 0, sys: 0, idle: n * 500, irq: 0 } }];
  };
}
const PS_ARGS = ['-eo', 'pid=,ppid=,pgid=,rss=,time='];

const SAMPLE = {
  grantId: 'g1',
  at: 1_000,
  processes: 3,
  rssBytes: 51_101_696,
  footprintBytes: null,
  cpuMs: 338_930,
  cores: null
};

function setup(answer: string | Error = PS) {
  const calls: Array<[string, readonly string[]]> = [];
  let gate: Promise<void> | null = null;
  const run: ProbeDeps['run'] = async (file, args) => {
    calls.push([file, args]);
    if (gate) await gate;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const probe = fallbackProbe({ run, now: () => 1_000, os: OS });
  return {
    probe,
    calls,
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        release();
        gate = null;
      };
    }
  };
}

describe('fallbackProbe', () => {
  it('samples the machine from node:os without running anything', async () => {
    const { probe, calls } = setup();
    expect(await probe.machine()).toEqual({
      at: 1_000,
      loadAvg1: 9.5,
      pressureLevel: 1,
      swapUsedBytes: null,
      swapOutPages: null,
      swapInPages: null,
      compressorBytes: null,
      freeBytes: 123_456,
      kernelCpuMs: null,
      kernelCores: null,
      busyCores: null
    });
    expect(calls).toEqual([]);
  });

  it('reads the CPUs when created, then once for each machine sample', async () => {
    const cpus = vi.fn(halfBusyCpus());
    const run: ProbeDeps['run'] = async () => '';
    const probe = fallbackProbe({ run, now: () => 1_000, os: { ...OS, cpus } });
    expect(cpus).toHaveBeenCalledTimes(1);
    expect((await probe.machine()).busyCores).toBe(0.5);
    expect((await probe.machine()).busyCores).toBe(0.5);
    expect(cpus).toHaveBeenCalledTimes(3);
  });

  it('runs ps once, without footprint', async () => {
    const { probe, calls } = setup();
    expect(await probe.trees([root], { footprint: false })).toEqual([SAMPLE]);
    expect(calls).toEqual([['ps', PS_ARGS]]);
  });

  it('never runs top, even with footprint', async () => {
    const { probe, calls } = setup();
    expect(await probe.trees([root], { footprint: true })).toEqual([SAMPLE]);
    expect(calls).toEqual([['ps', PS_ARGS]]);
  });

  it('reports an empty tree when ps rejects', async () => {
    const { probe } = setup(new Error('boom'));
    expect(await probe.trees([root], { footprint: false })).toEqual([
      {
        grantId: 'g1',
        at: 1_000,
        processes: 0,
        rssBytes: 0,
        footprintBytes: null,
        cpuMs: null,
        cores: null
      }
    ]);
  });

  it('resolves [] and runs nothing for no roots', async () => {
    const { probe, calls } = setup();
    expect(await probe.trees([], { footprint: true })).toEqual([]);
    expect(await probe.trees([], { footprint: false })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('runs ps once for equal calls made while it is in flight', async () => {
    const { probe, calls, hold } = setup();
    const release = hold();
    const a = probe.trees([root], { footprint: false });
    const b = probe.trees([root], { footprint: false });
    release();
    expect(await a).toEqual([SAMPLE]);
    expect(await b).toEqual([SAMPLE]);
    expect(calls).toHaveLength(1);
  });

  it('reports an empty tree when run throws synchronously', async () => {
    const run: ProbeDeps['run'] = () => {
      throw new Error('sync');
    };
    const probe = fallbackProbe({ run, now: () => 1_000, os: OS });
    expect(await probe.trees([root], { footprint: false })).toEqual([
      {
        grantId: 'g1',
        at: 1_000,
        processes: 0,
        rssBytes: 0,
        footprintBytes: null,
        cpuMs: null,
        cores: null
      }
    ]);
  });
});

describe('fallbackProbe tree cores', () => {
  it('remembers each process between samples', async () => {
    let t = 1_000;
    let time = '0:01.76';
    const run: ProbeDeps['run'] = async () => PS.replace('0:01.76', time);
    const probe = fallbackProbe({ run, now: () => t, os: OS });
    const cores = async (): Promise<unknown> =>
      (await probe.trees([root], { footprint: false }))[0]?.cores;
    expect(await cores()).toBeNull();
    t = 3_000;
    time = '0:04.76';
    expect(await cores()).toBe(1.5);
  });
});
