export interface FitFifoParams {
  settleMs: number;
  memFraction: number;
  unknownBytes: number;
  maxRunning: number;
  brakePressureLevel: number;
  brakeSwapOutPagesPerSec: number;
  brakeKernelCpuCores: number;
  brakeLoadPerCore: number;
  cpuFraction: number;
  unknownCores: number;
  busyWaitMs: number;
  shortUnitMs: number;
}

export const DEFAULTS: Readonly<FitFifoParams> = Object.freeze({
  settleMs: 8000,
  memFraction: 0.6,
  unknownBytes: 6e9,
  maxRunning: 0,
  brakePressureLevel: 2,
  brakeSwapOutPagesPerSec: 500,
  brakeKernelCpuCores: 1.5,
  brakeLoadPerCore: 1.5,
  cpuFraction: 0.8,
  unknownCores: 4,
  busyWaitMs: 300_000,
  shortUnitMs: 30_000
});

export function resolveParams(params: Record<string, number>): FitFifoParams {
  const resolved: FitFifoParams = { ...DEFAULTS };
  for (const name of Object.keys(DEFAULTS) as (keyof FitFifoParams)[]) {
    if (!Object.hasOwn(params, name)) continue;
    const value: unknown = params[name];
    if (typeof value === 'number' && Number.isFinite(value)) resolved[name] = value;
  }
  return resolved;
}

export function ceilingOf(params: FitFifoParams, cores: number): number {
  return params.maxRunning !== 0 ? params.maxRunning : Math.max(2, Math.floor(cores / 3));
}
