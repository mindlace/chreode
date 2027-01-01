import { describe, expect, it } from 'vitest';
import { parseCpuTime, parseMem, parsePs, parseSysctl, parseTop, parseVmStat } from './parse.js';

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

describe('parseCpuTime', () => {
  it('reads minutes, hours and days forms', () => {
    expect(parseCpuTime('0:32.10')).toBe(32_100);
    expect(parseCpuTime('530:01.17')).toBe(31_801_170);
    expect(parseCpuTime('00:01.03')).toBe(1_030);
    expect(parseCpuTime('12:44:02')).toBe(45_842_000);
    expect(parseCpuTime('1-02:03:04')).toBe(93_784_000);
    expect(parseCpuTime('1-02:03:04.50')).toBe(93_784_500);
  });

  it('returns null for other forms', () => {
    expect(parseCpuTime('')).toBeNull();
    expect(parseCpuTime('TIME')).toBeNull();
    expect(parseCpuTime('1:2:3:4')).toBeNull();
  });
});

describe('parseMem', () => {
  it('reads bytes and suffixed sizes', () => {
    expect(parseMem('512')).toBe(512);
    expect(parseMem('0B')).toBe(0);
    expect(parseMem('512B')).toBe(512);
    expect(parseMem('7777K')).toBe(7_963_648);
    expect(parseMem('345M')).toBe(361_758_720);
    expect(parseMem('2G')).toBe(2_147_483_648);
    expect(parseMem('1.5G')).toBe(1_610_612_736);
    expect(parseMem('345M+')).toBe(361_758_720);
    expect(parseMem('12K-')).toBe(12_288);
  });

  it('returns null for other forms', () => {
    expect(parseMem('N/A')).toBeNull();
    expect(parseMem('5T')).toBeNull();
    expect(parseMem('MEM')).toBeNull();
    expect(parseMem('')).toBeNull();
  });
});

describe('parseSysctl', () => {
  it('reads the captured output', () => {
    expect(parseSysctl(SYSCTL)).toEqual({
      pressureLevel: 1,
      swapUsedBytes: Math.round(5273.88 * 1024 ** 2),
      loadAvg1: 6.28
    });
  });

  it('reads the pressure level from the first line', () => {
    expect(parseSysctl('2\n').pressureLevel).toBe(2);
    expect(parseSysctl('4\n').pressureLevel).toBe(4);
    expect(parseSysctl('3\n').pressureLevel).toBe(1);
    expect(parseSysctl('0\n').pressureLevel).toBe(1);
    expect(parseSysctl('x\n').pressureLevel).toBe(1);
  });

  it('reads K and G swap figures', () => {
    expect(parseSysctl('1\ntotal = 1.00G  used = 12.00K  free = 0.00K\n').swapUsedBytes).toBe(
      12_288
    );
    expect(parseSysctl('1\ntotal = 4.00G  used = 2.00G  free = 2.00G\n').swapUsedBytes).toBe(
      2_147_483_648
    );
  });

  it('tolerates missing data', () => {
    expect(parseSysctl('')).toEqual({ pressureLevel: 1, swapUsedBytes: null, loadAvg1: null });
    expect(parseSysctl('1\nnonsense\nnonsense\n')).toEqual({
      pressureLevel: 1,
      swapUsedBytes: null,
      loadAvg1: null
    });
  });
});

describe('parseVmStat', () => {
  it('reads the captured output', () => {
    expect(parseVmStat(VM_STAT)).toEqual({
      freeBytes: 307_757_056,
      compressorBytes: 5_063_426_048,
      swapOutPages: 23_649_124,
      swapInPages: 17_851_062
    });
  });

  it('returns nulls for empty input', () => {
    expect(parseVmStat('')).toEqual({
      freeBytes: null,
      compressorBytes: null,
      swapOutPages: null,
      swapInPages: null
    });
  });

  it('nulls the byte fields without the page size line', () => {
    const rest = VM_STAT.split('\n').slice(1).join('\n');
    expect(parseVmStat(rest)).toEqual({
      freeBytes: null,
      compressorBytes: null,
      swapOutPages: 23_649_124,
      swapInPages: 17_851_062
    });
  });

  it('nulls each swap count without its line', () => {
    const without = VM_STAT.split('\n')
      .filter((line) => !/^Swap(ins|outs)/.test(line))
      .join('\n');
    expect(parseVmStat(without)).toEqual({
      freeBytes: 307_757_056,
      compressorBytes: 5_063_426_048,
      swapOutPages: null,
      swapInPages: null
    });
  });
});

describe('parsePs', () => {
  it('reads the captured rows', () => {
    const ps = parsePs(PS);
    expect(ps).toHaveLength(6);
    expect(ps[0]).toEqual({ pid: 1, ppid: 0, pgid: 1, rssKb: 7824, cpuMs: 5_285_000 });
    expect(ps[2]).toEqual({ pid: 612, ppid: 1, pgid: 612, rssKb: 61072, cpuMs: 31_801_170 });
  });

  it('returns no rows for empty input', () => {
    expect(parsePs('')).toEqual([]);
  });

  it('skips bad lines', () => {
    expect(parsePs(PS + '\n\n  12 x 12 5 0:01.00\n  13 1 13\n')).toHaveLength(6);
  });
});

describe('parseTop', () => {
  it('reads the rows after the PID header', () => {
    const top = parseTop(TOP)!;
    expect(top).toHaveLength(6);
    expect(top[0]).toEqual({ pid: 98888, memBytes: 7_963_648, cpuMs: 1_030 });
    expect(top[5]).toEqual({ pid: 0, memBytes: 98_566_144, cpuMs: 45_842_000 });
  });

  it('returns null without a PID header', () => {
    expect(parseTop('Processes: 1 total\n')).toBeNull();
    expect(parseTop('')).toBeNull();
  });

  it('skips bad lines', () => {
    expect(parseTop(TOP + '\n\nnot a row\n')).toHaveLength(6);
  });

  it('reads the cells separately', () => {
    expect(parseTop(TOP.replace('94M ', 'N/A '))![5]).toEqual({
      pid: 0,
      memBytes: null,
      cpuMs: 45_842_000
    });
    expect(parseTop(TOP.replace('12:44:02', '--'))![5]).toEqual({
      pid: 0,
      memBytes: 98_566_144,
      cpuMs: null
    });
  });
});
