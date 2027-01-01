import type { History, LogRecord, UnitEstimate, UnitKey, UnitOutcome } from '../contract/index.js';
import { resolveLogDeps, type LogDeps } from './deps.js';
import { readLogLines } from './reader.js';

export const WINDOW = 10;
/** An unseen variant is sized by this share of its label's runs, so one huge run does not size all. */
export const POOL_PEAK_QUANTILE = 0.9;
export const SHORT_UNIT_MS = 4000;
export const SHORT_UNIT_PEAK_BYTES = 256 * 1024 * 1024;
export const SHORT_UNIT_PEAK_CORES = 1;

type Release = Extract<LogRecord, { type: 'release' }>;

interface Sample {
  peak: number | null;
  state: UnitOutcome['state'];
  durationMs: number;
  coRan: boolean;
  cpuCores: number | null;
  peakCores: number | null;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The smallest value that at least a share `q` of the values do not exceed. */
function quantile(values: readonly number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(q * s.length) - 1)]!;
}

export function isSample(outcome: UnitOutcome): boolean {
  return (
    outcome.state === 'passed' ||
    outcome.state === 'failed' ||
    outcome.state === 'timed-out' ||
    outcome.state === 'exited'
  );
}

export function samplePeak(release: Release): number | null {
  if (release.peakFootprintBytes !== null) return release.peakFootprintBytes;
  if (release.peakRssBytes !== null) return release.peakRssBytes;
  return release.outcome.durationMs < SHORT_UNIT_MS ? SHORT_UNIT_PEAK_BYTES : null;
}

function samplePeakCores(release: Release): number | null {
  if (typeof release.peakCores === 'number') return release.peakCores;
  return release.outcome.durationMs < SHORT_UNIT_MS ? SHORT_UNIT_PEAK_CORES : null;
}

function medianDuration(samples: readonly Sample[]): number | null {
  const done = samples.filter((s) => s.state === 'passed' || s.state === 'exited');
  return median((done.length > 0 ? done : samples).map((s) => s.durationMs));
}

function compute(samples: readonly Sample[], peakQuantile = 1): UnitEstimate | null {
  const peaks = samples.map((s) => s.peak).filter((p): p is number => p !== null);
  if (peaks.length === 0) return null;
  const cores = samples.map((s) => s.cpuCores).filter((c): c is number => c !== null);
  const peakCores = samples.map((s) => s.peakCores).filter((c): c is number => c !== null);
  return {
    samples: samples.length,
    peakBytes: quantile(peaks, peakQuantile),
    durationMs: medianDuration(samples)!,
    soloDurationMs: medianDuration(samples.filter((s) => !s.coRan)),
    cpuCores: median(cores),
    peakCores: median(peakCores)
  };
}

type Grant = Extract<LogRecord, { type: 'grant' }>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNumberOrNull = (v: unknown): boolean => v === null || isNumber(v);

function isCompleteGrant(r: Grant): boolean {
  const unit: unknown = r.unit;
  const key = isObject(unit) ? unit.key : undefined;
  return (
    typeof r.grantId === 'string' &&
    isObject(key) &&
    typeof key.repo === 'string' &&
    typeof key.label === 'string' &&
    typeof key.variant === 'string'
  );
}

function isCompleteRelease(r: Release): boolean {
  const outcome: unknown = r.outcome;
  return (
    typeof r.grantId === 'string' &&
    isObject(outcome) &&
    typeof outcome.state === 'string' &&
    isNumber(outcome.durationMs) &&
    typeof r.coRan === 'boolean' &&
    isNumberOrNull(r.peakFootprintBytes) &&
    isNumberOrNull(r.peakRssBytes) &&
    isNumberOrNull(r.cpuMs) &&
    (r.peakCores === undefined || isNumberOrNull(r.peakCores))
  );
}

const keyString = (k: UnitKey): string => JSON.stringify([k.repo, k.label, k.variant]);

export function createHistory(): History {
  const grants = new Map<string, UnitKey>();
  const windows = new Map<string, { key: UnitKey; samples: Sample[] }>();

  return {
    observe(record) {
      if (record.type === 'grant') {
        if (!isCompleteGrant(record)) return;
        grants.set(record.grantId, record.unit.key);
        return;
      }
      if (record.type !== 'release' || !isCompleteRelease(record)) return;
      const key = grants.get(record.grantId);
      if (key === undefined) return;
      grants.delete(record.grantId);
      if (!isSample(record.outcome)) return;
      const { durationMs } = record.outcome;
      const sample: Sample = {
        peak: samplePeak(record),
        state: record.outcome.state,
        durationMs,
        coRan: record.coRan,
        cpuCores: record.cpuMs !== null && durationMs > 0 ? record.cpuMs / durationMs : null,
        peakCores: samplePeakCores(record)
      };
      const id = keyString(key);
      const w = windows.get(id) ?? { key, samples: [] };
      w.samples.push(sample);
      if (w.samples.length > WINDOW) w.samples.shift();
      windows.set(id, w);
    },

    estimate(key) {
      const own = windows.get(keyString(key));
      if (own !== undefined) return compute(own.samples);
      if (key.variant === '') return null;
      const pool: Sample[] = [];
      for (const w of windows.values()) {
        if (w.key.repo === key.repo && w.key.label === key.label) pool.push(...w.samples);
      }
      return compute(pool, POOL_PEAK_QUANTILE);
    }
  };
}

export function loadHistory(
  logDir: string,
  opts: { days?: number } = {},
  deps?: Partial<LogDeps>
): History {
  const d = resolveLogDeps(deps);
  const since = d.now() - (opts.days ?? 30) * 86_400_000;
  const history = createHistory();
  for (const line of readLogLines(logDir, since, d)) {
    if (!line.includes('"type":"grant"') && !line.includes('"type":"release"')) continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    const r = v as { v?: unknown; at?: unknown };
    if (r.v !== 1 || typeof r.at !== 'number' || r.at < since) continue;
    history.observe(v as LogRecord);
  }
  return history;
}
