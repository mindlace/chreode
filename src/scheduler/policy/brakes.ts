import type { MachineSample } from '../contract/index.js';
import type { FitFifoParams } from './params.js';

/** Samples further apart than this, or older than this, say nothing about the machine now. */
export const SAMPLE_GAP_MS = 10_000;

/** Pages read back from swap each second; null where the two samples cannot tell. */
function swapInRate(sample: MachineSample, previous: MachineSample | null): number | null {
  // A sample in an older log has no swapInPages.
  const now = sample.swapInPages ?? null;
  const before = previous?.swapInPages ?? null;
  if (previous === null || now === null || before === null) return null;
  const ms = sample.at - previous.at;
  return ms <= 0 || ms > SAMPLE_GAP_MS ? null : (now - before) / (ms / 1000);
}

/** What shows that memory is thrashing. Swap writes alone are idle pages going out: normal. */
export function thrashSignals(
  sample: MachineSample,
  previous: MachineSample | null,
  params: FitFifoParams
): string[] {
  if (sample.pressureLevel === 4) return ['pressure'];
  if (sample.pressureLevel !== 2) return [];
  const rate = swapInRate(sample, previous);
  return rate !== null && rate > params.brakeSwapInPagesPerSec ? ['pressure', 'swap-in'] : [];
}
