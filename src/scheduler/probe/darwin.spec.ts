import { describe, expect, it, vi } from 'vitest';
import type { TreeSample } from '../contract/index.js';
import { darwinProbe } from './darwin.js';
import type { ProbeDeps } from './deps.js';

const SYSCTL = `1
total = 6144.00M  used = 5273.88M  free = 870.12M  (encrypted)
{ 6.28 3.24 3.13 }
`;

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    18784.
Pages active:                                 485886.
Pages inactive:                               483470.
Pages speculative:                              1083.
Pages throttled:                                   0.
Pages wired down:                             215881.
Pages purgeable:                                 186.
"Translation faults":                    24849867112.
Pages copy-on-write:                       729281767.
Pages zero filled:                       15309386964.
Pages reactivated:                        2038805709.
Pages purged:                               47128253.
File-backed pages:                            224497.
Anonymous pages:                              745942.
Pages stored in compressor:                   624049.
Pages occupied by compressor:                 309047.
Decompressions:                           1819469331.
Compressions:                             2180884866.
Pageins:                                   259470505.
Pageouts:                                      16709.
Swapins:                                    17851062.
Swapouts:                                   23649124.
`;

const PS = `    1     0     1   7824  88:05.00
  229 95979   229  42512   0:32.10
  612     1   612  61072 530:01.17
58939 58260 58939   9504   0:01.76
58958 58939 58939  32256   4:29.64
58959 58958 58939   8144   1:07.53
`;

const TOP = `Processes: 685 total, 3 running, 682 sleeping, 6062 threads
2026/11/28 09:49:06
Load Avg: 6.28, 3.24, 3.13
CPU usage: 18.45% user, 16.30% sys, 65.23% idle
SharedLibs: 731M resident, 137M data, 108M linkedit.
MemRegions: 789814 total, 11G resident, 133M private, 1423M shared.
PhysMem: 23G used (3393M wired, 4799M compressor), 216M unused.
VM: 380T vsize, 57G framework vsize, 17851118(0) swapins, 23649124(0) swapouts.
Networks: packets: 390235826/739G in, 356163139/695G out.
Disks: 100811148/1914G read, 197241713/3265G written.

PID    MEM   TIME
98888  7777K 00:01.03
98797  345M  05:31.58
58939  25M   00:01.75
58958  192M  04:29.65
58959  14M   01:07.52
0      94M   12:44:02
`;

const root = { grantId: 'g1', rootPid: 58939, pgid: 58939 };
const TOP2 = TOP.replace('12:44:02', '12:44:05');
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
const PS_ARGS = ['-axo', 'pid=,ppid=,pgid=,rss=,time='];
const TOP_ARGS = ['-l', '1', '-stats', 'pid,mem,time'];

const BASE = {
  grantId: 'g1',
  at: 1_000,
  processes: 3,
  rssBytes: 51_101_696,
  footprintBytes: null,
  cpuMs: 338_930,
  cores: null
};

type Answer = string | Error;

function setup(init: Partial<Record<'ps' | 'top' | 'sysctl' | 'vm_stat', Answer>> = {}) {
  const answers: Record<string, Answer> = {
    ps: PS,
    top: TOP,
    sysctl: SYSCTL,
    vm_stat: VM_STAT,
    ...init
  };
  const calls: Array<[string, readonly string[]]> = [];
  let gate: Promise<void> | null = null;
  let t = 1_000;
  const run: ProbeDeps['run'] = async (file, args) => {
    calls.push([file, args]);
    if (gate) await gate;
    const answer = answers[file]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const probe = darwinProbe({ run, now: () => t, os: OS });
  return {
    probe,
    calls,
    answers,
    setTime: (v: number) => {
      t = v;
    },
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

describe('darwinProbe trees', () => {
  it('runs only ps without footprint', async () => {
    const { probe, calls } = setup();
    expect(await probe.trees([root], { footprint: false })).toEqual([BASE]);
    expect(calls).toEqual([['ps', PS_ARGS]]);
  });

  it('starts ps and top together with footprint', async () => {
    const { probe, calls, hold } = setup();
    const release = hold();
    const pending = probe.trees([root], { footprint: true });
    await Promise.resolve();
    expect(calls).toEqual([
      ['ps', PS_ARGS],
      ['top', TOP_ARGS]
    ]);
    release();
    expect(await pending).toEqual([{ ...BASE, footprintBytes: 242_221_056 }]);
  });

  it('reports an empty tree when ps rejects, and still records kernel_task', async () => {
    const { probe } = setup({ ps: new Error('boom') });
    expect(await probe.trees([root], { footprint: true })).toEqual([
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
    expect((await probe.machine()).kernelCpuMs).toBe(45_842_000);
  });

  it('leaves footprint null when top rejects', async () => {
    const { probe } = setup({ top: new Error('boom') });
    expect(await probe.trees([root], { footprint: true })).toEqual([BASE]);
  });

  it('leaves footprint null when top has no PID line', async () => {
    const { probe } = setup({ top: 'Processes: 1 total\n' });
    expect(await probe.trees([root], { footprint: true })).toEqual([BASE]);
  });

  it('resolves [] without running anything for no roots and no footprint', async () => {
    const { probe, calls } = setup();
    expect(await probe.trees([], { footprint: false })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('runs only top for no roots with footprint, and records kernel_task', async () => {
    const { probe, calls } = setup();
    expect(await probe.trees([], { footprint: true })).toEqual([]);
    expect(calls).toEqual([['top', TOP_ARGS]]);
    expect((await probe.machine()).kernelCpuMs).toBe(45_842_000);
  });

  it('counts a null MEM cell as 0 bytes', async () => {
    const { probe } = setup({ top: TOP.replace('192M ', 'N/A  ') });
    const [sample] = await probe.trees([root], { footprint: true });
    expect(sample!.footprintBytes).toBe(40_894_464);
  });

  it('leaves footprint null when no tree pid has a top row', async () => {
    const dropped = TOP.split('\n')
      .filter((l) => !/^(58939|58958|58959) /.test(l))
      .join('\n');
    const { probe } = setup({ top: dropped });
    expect(await probe.trees([root], { footprint: true })).toEqual([BASE]);
  });

  it('resolves when run rejects for every command', async () => {
    const boom = new Error('boom');
    const { probe } = setup({ ps: boom, top: boom, sysctl: boom, vm_stat: boom });
    expect(await probe.trees([root], { footprint: true })).toEqual([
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
    expect(await probe.trees([root], { footprint: false })).toHaveLength(1);
    expect(await probe.trees([], { footprint: true })).toEqual([]);
    expect((await probe.machine()).at).toBe(1_000);
  });
});

describe('darwinProbe kernel_task readings', () => {
  const kernel = async (p: ReturnType<typeof setup>['probe']) => {
    const m = await p.machine();
    return { kernelCpuMs: m.kernelCpuMs, kernelCores: m.kernelCores };
  };

  it('follows the top readings through one continuous sequence', async () => {
    const s = setup();
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: null, kernelCores: null });

    await s.probe.trees([root], { footprint: false });
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: null, kernelCores: null });

    s.setTime(1_000);
    await s.probe.trees([root], { footprint: true });
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: 45_842_000, kernelCores: null });

    s.setTime(3_000);
    s.answers.top = TOP2;
    await s.probe.trees([root], { footprint: true });
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });

    s.setTime(9_000);
    s.answers.top = new Error('boom');
    await s.probe.trees([root], { footprint: true });
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });

    s.answers.top = TOP.split('\n')
      .filter((l) => !l.startsWith('0 '))
      .join('\n');
    await s.probe.trees([root], { footprint: true });
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });

    s.answers.top = TOP.replace('12:44:02', '--');
    await s.probe.trees([root], { footprint: true });
    expect(await kernel(s.probe)).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });
  });

  it('records the reading when pid 0 has a null MEM cell', async () => {
    const s = setup({ top: TOP.replace('94M ', 'N/A') });
    s.setTime(1_000);
    await s.probe.trees([root], { footprint: true });
    expect((await s.probe.machine()).kernelCpuMs).toBe(45_842_000);
  });
});

describe('darwinProbe sharing', () => {
  it('shares trees and machine calls made while run is pending', async () => {
    const { probe, calls, hold } = setup();
    const release = hold();
    const a = probe.trees([root], { footprint: true });
    const b = probe.trees([root], { footprint: true });
    const m1 = probe.machine();
    const m2 = probe.machine();
    await Promise.resolve();
    expect(calls.filter(([f]) => f === 'ps')).toHaveLength(1);
    expect(calls.filter(([f]) => f === 'top')).toHaveLength(1);
    expect(calls.filter(([f]) => f === 'sysctl')).toHaveLength(1);
    expect(calls.filter(([f]) => f === 'vm_stat')).toHaveLength(1);
    const c = probe.trees([root], { footprint: false });
    await Promise.resolve();
    expect(calls.filter(([f]) => f === 'ps')).toHaveLength(2);
    release();
    await Promise.all([a, b, c, m1, m2]);
    expect(await a).toBe(await b);
  });

  it('shares a call made with an equal but different roots array', async () => {
    const { probe, calls, hold } = setup();
    const release = hold();
    const a = probe.trees([root], { footprint: false });
    const b = probe.trees([{ ...root }], { footprint: false });
    await Promise.resolve();
    expect(calls.filter(([f]) => f === 'ps')).toHaveLength(1);
    release();
    expect(await a).toBe(await b);
  });

  it('reports empty trees and machine defaults when run throws synchronously', async () => {
    const run: ProbeDeps['run'] = () => {
      throw new Error('sync');
    };
    const probe = darwinProbe({ run, now: () => 1_000, os: OS });
    expect(await probe.trees([root], { footprint: true })).toEqual([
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
    expect((await probe.machine()).loadAvg1).toBe(9.5);
  });
});

describe('darwinProbe busy cores', () => {
  const run: ProbeDeps['run'] = async () => '';

  it('reads the CPUs when created, then once for each machine sample', async () => {
    const cpus = vi.fn(halfBusyCpus());
    const probe = darwinProbe({ run, now: () => 1_000, os: { ...OS, cpus } });
    expect(cpus).toHaveBeenCalledTimes(1);
    expect((await probe.machine()).busyCores).toBe(0.5);
    expect((await probe.machine()).busyCores).toBe(0.5);
    expect(cpus).toHaveBeenCalledTimes(3);
  });
});

describe('darwinProbe tree cores', () => {
  it('remembers each process between samples', async () => {
    let t = 1_000;
    let time = '0:01.76';
    const run: ProbeDeps['run'] = async () => PS.replace('0:01.76', time);
    const probe = darwinProbe({ run, now: () => t, os: OS });
    const cores = async (): Promise<unknown> =>
      (await probe.trees([root], { footprint: false }))[0]?.cores;
    expect(await cores()).toBeNull();
    t = 3_000;
    time = '0:04.76';
    expect(await cores()).toBe(1.5);
  });

  it('times the trees when ps answers and kernel_task when top does', async () => {
    let t = 1_000;
    let time = '0:01.76';
    let top = TOP;
    let answerTop: () => void = () => {};
    const run: ProbeDeps['run'] = (file) => {
      if (file !== 'top') return Promise.resolve(file === 'ps' ? PS.replace('0:01.76', time) : '');
      return new Promise((resolve) => {
        answerTop = () => resolve(top);
      });
    };
    const probe = darwinProbe({ run, now: () => t, os: OS });
    /** One sample whose ps answers at `at` and whose top answers 1.5 s later. */
    const slowTop = async (at: number): Promise<TreeSample | undefined> => {
      t = at;
      const pending = probe.trees([root], { footprint: true });
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      t = at + 1_500;
      answerTop();
      return (await pending)[0];
    };
    expect(await slowTop(1_000)).toMatchObject({ at: 1_000, cores: null });
    // 3 s of CPU in the 2 s to the next ps, whatever top took.
    t = 3_000;
    time = '0:04.76';
    expect((await probe.trees([root], { footprint: false }))[0]?.cores).toBe(1.5);
    // kernel_task's 3 s of CPU fall between the two tops, at 2.5 s and 5.5 s.
    top = TOP2;
    await slowTop(4_000);
    expect((await probe.machine()).kernelCores).toBe(1);
  });
});
