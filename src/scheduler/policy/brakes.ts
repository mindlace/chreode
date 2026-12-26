import type { MachineSample } from '../contract/index.js';
import type { FitFifoParams } from './params.js';

function swapRate(sample: MachineSample, previous: MachineSample | null): number | null {
  if (previous === null) return null;
  if (sample.swapOutPages === null || previous.swapOutPages === null) return null;
  if (sample.at <= previous.at) return null;
  return (sample.swapOutPages - previous.swapOutPages) / ((sample.at - previous.at) / 1000);
}

export function brakeSignals(
  sample: MachineSample | null,
  previousSample: MachineSample | null,
  cores: number,
  params: FitFifoParams
): string[] {
  if (sample === null) return [];
  const signals: string[] = [];
  if (sample.pressureLevel >= params.brakePressureLevel) signals.push('pressure');
  const rate = swapRate(sample, previousSample);
  if (rate !== null && rate > params.brakeSwapOutPagesPerSec) signals.push('swap');
  if (sample.kernelCores !== null && sample.kernelCores > params.brakeKernelCpuCores) {
    signals.push('kernel');
  }
  // The load average stands in for CPU use only where that is not measured.
  const measured = typeof sample.busyCores === 'number';
  if (!measured && sample.loadAvg1 > params.brakeLoadPerCore * cores) signals.push('load');
  return signals;
}
