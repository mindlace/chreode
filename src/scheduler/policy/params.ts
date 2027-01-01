/** What every policy here takes. */
export interface SharedParams {
  memFraction: number;
  unknownBytes: number;
  brakeSwapInPagesPerSec: number;
  brakeAfterMs: number;
}

export interface FitFifoParams extends SharedParams {
  shortUnitMs: number;
}

export interface ThroughputParams extends SharedParams {
  passLimitMs: number;
}

const SHARED: Readonly<SharedParams> = {
  memFraction: 0.75,
  unknownBytes: 6e9,
  brakeSwapInPagesPerSec: 500,
  brakeAfterMs: 10_000
};

export const DEFAULTS: Readonly<FitFifoParams> = Object.freeze({ ...SHARED, shortUnitMs: 30_000 });

export const THROUGHPUT_DEFAULTS: Readonly<ThroughputParams> = Object.freeze({
  ...SHARED,
  passLimitMs: 300_000
});

function resolve<T extends SharedParams>(defaults: Readonly<T>, params: Record<string, number>): T {
  const resolved: T = { ...defaults };
  for (const name of Object.keys(defaults)) {
    if (!Object.hasOwn(params, name)) continue;
    const value: unknown = params[name];
    if (typeof value === 'number' && Number.isFinite(value))
      Object.assign(resolved, { [name]: value });
  }
  return resolved;
}

export function resolveParams(params: Record<string, number>): FitFifoParams {
  return resolve(DEFAULTS, params);
}

export function resolveThroughputParams(params: Record<string, number>): ThroughputParams {
  return resolve(THROUGHPUT_DEFAULTS, params);
}
