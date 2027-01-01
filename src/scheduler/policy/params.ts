export interface FitFifoParams {
  memFraction: number;
  unknownBytes: number;
  brakeSwapInPagesPerSec: number;
  brakeAfterMs: number;
  shortUnitMs: number;
}

export const DEFAULTS: Readonly<FitFifoParams> = Object.freeze({
  memFraction: 0.6,
  unknownBytes: 6e9,
  brakeSwapInPagesPerSec: 500,
  brakeAfterMs: 10_000,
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
