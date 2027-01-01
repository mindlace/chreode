/** The value at rank ceil(0.9 n) of the sorted rates; null for none. */
export function nearPeak(rates: readonly number[]): number | null {
  const sorted = [...rates].sort((a, b) => a - b);
  return sorted[Math.ceil((9 * sorted.length) / 10) - 1] ?? null;
}
