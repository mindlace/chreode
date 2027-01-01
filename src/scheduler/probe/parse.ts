export interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  rssKb: number;
  cpuMs: number;
}
export interface TopRow {
  pid: number;
  memBytes: number | null;
  cpuMs: number | null;
}
export interface SysctlReading {
  pressureLevel: 1 | 2 | 4;
  swapUsedBytes: number | null;
  loadAvg1: number | null;
}
export interface VmStatReading {
  freeBytes: number | null;
  compressorBytes: number | null;
  swapOutPages: number | null;
  swapInPages: number | null;
}

const UNITS: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

const CPU_TIME = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)(?:\.(\d+))?$/;
const INTEGER = /^\d+$/;

/** `[[days-]hours:]minutes:seconds[.hundredths]` to whole milliseconds; null if not that form. */
export function parseCpuTime(text: string): number | null {
  const m = CPU_TIME.exec(text);
  if (!m) return null;
  const days = Number(m[1] ?? 0);
  const hours = Number(m[2] ?? 0);
  const minutes = Number(m[3]);
  const seconds = Number(m[4]);
  const fraction = m[5] === undefined ? 0 : Number(`0.${m[5]}`);
  const wholeSeconds = ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
  return Math.round((wholeSeconds + fraction) * 1000);
}

/**
 * A number, an optional B, K, M or G (B and none are bytes; K, M, G powers of 1024), an optional
 * trailing + or -, to whole bytes; null for any other form.
 */
export function parseMem(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([BKMG])?[+-]?$/.exec(text);
  if (!m) return null;
  return Math.round(Number(m[1]) * UNITS[m[2] ?? 'B']!);
}

export function parseSysctl(out: string): SysctlReading {
  const first = out.split('\n', 1)[0]?.trim();
  const pressureLevel = first === '2' ? 2 : first === '4' ? 4 : 1;
  const swap = /used\s*=\s*(\d+(?:\.\d+)?)([KMG])/.exec(out);
  const load = /\{\s*(\d+(?:\.\d+)?)/.exec(out);
  return {
    pressureLevel,
    swapUsedBytes: swap ? Math.round(Number(swap[1]) * UNITS[swap[2]!]!) : null,
    loadAvg1: load ? Number(load[1]) : null
  };
}

export function parseVmStat(out: string): VmStatReading {
  const pageSize = /page size of (\d+) bytes/.exec(out.split('\n', 1)[0] ?? '');
  const size = pageSize ? Number(pageSize[1]) : null;
  const pages = (label: string): number | null => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.`, 'm').exec(out);
    return m ? Number(m[1]) : null;
  };
  const bytes = (label: string): number | null => {
    const count = pages(label);
    return size === null || count === null ? null : count * size;
  };
  return {
    freeBytes: bytes('Pages free'),
    compressorBytes: bytes('Pages occupied by compressor'),
    swapOutPages: pages('Swapouts'),
    swapInPages: pages('Swapins')
  };
}

export function parsePs(out: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of out.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length !== 5 || !f.slice(0, 4).every((x) => INTEGER.test(x))) continue;
    const cpuMs = parseCpuTime(f[4]!);
    if (cpuMs === null) continue;
    rows.push({
      pid: Number(f[0]),
      ppid: Number(f[1]),
      pgid: Number(f[2]),
      rssKb: Number(f[3]),
      cpuMs
    });
  }
  return rows;
}

/** null when no line begins with `PID`. */
export function parseTop(out: string): TopRow[] | null {
  const lines = out.split('\n');
  const header = lines.findIndex((line) => line.startsWith('PID'));
  if (header < 0) return null;
  const rows: TopRow[] = [];
  for (const line of lines.slice(header + 1)) {
    const f = line.trim().split(/\s+/);
    if (f.length !== 3 || !INTEGER.test(f[0]!)) continue;
    rows.push({ pid: Number(f[0]), memBytes: parseMem(f[1]!), cpuMs: parseCpuTime(f[2]!) });
  }
  return rows;
}
