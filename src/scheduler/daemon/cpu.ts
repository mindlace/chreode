export interface CpuReading {
  at: number;
  cpuMs: number | null;
}

export interface OutsideReading {
  at: number;
  cores: number;
}

export const OUTSIDE_WINDOW_MS = 20_000;
export const OUTSIDE_SAMPLES = 5;

/** Cores between two tree samples; never negative; null when no time passed or a cpuMs is null. */
export function coreRate(from: CpuReading, to: CpuReading): number | null {
  const ms = to.at - from.at;
  if (ms <= 0 || from.cpuMs === null || to.cpuMs === null) return null;
  return Math.max(0, (to.cpuMs - from.cpuMs) / ms);
}

/** The value at rank ceil(0.9 n) of the sorted rates; null for none. */
export function nearPeak(rates: readonly number[]): number | null {
  const sorted = [...rates].sort((a, b) => a - b);
  return sorted[Math.ceil((9 * sorted.length) / 10) - 1] ?? null;
}

/** Mean of the newest OUTSIDE_SAMPLES readings no older than OUTSIDE_WINDOW_MS; null for none. */
export function outsideCores(readings: readonly OutsideReading[], now: number): number | null {
  const fresh = readings.filter((r) => now - r.at <= OUTSIDE_WINDOW_MS).slice(-OUTSIDE_SAMPLES);
  if (fresh.length === 0) return null;
  return fresh.reduce((sum, r) => sum + r.cores, 0) / fresh.length;
}
