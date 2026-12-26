export interface OutsideReading {
  at: number;
  cores: number;
}

export const OUTSIDE_WINDOW_MS = 20_000;
export const OUTSIDE_SAMPLES = 5;
/** On an empty machine, the most the newest reading may be old, and the time it may cover. */
export const FRESH_MS = 5000;

/** The value at rank ceil(0.9 n) of the sorted rates; null for none. */
export function nearPeak(rates: readonly number[]): number | null {
  const sorted = [...rates].sort((a, b) => a - b);
  return sorted[Math.ceil((9 * sorted.length) / 10) - 1] ?? null;
}

/**
 * Mean of the newest OUTSIDE_SAMPLES readings no older than OUTSIDE_WINDOW_MS; null for none. On an
 * empty machine it decides alone whether a unit starts, so it is null too once the newest reading
 * is older than FRESH_MS.
 */
export function outsideCores(
  readings: readonly OutsideReading[],
  now: number,
  empty = false
): number | null {
  const fresh = readings.filter((r) => now - r.at <= OUTSIDE_WINDOW_MS).slice(-OUTSIDE_SAMPLES);
  const newest = fresh.at(-1);
  if (newest === undefined || (empty && now - newest.at > FRESH_MS)) return null;
  return fresh.reduce((sum, r) => sum + r.cores, 0) / fresh.length;
}
