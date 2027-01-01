import type { LogRecord } from '../contract/index.js';
import { createHistory, isSample, median, samplePeak } from './history.js';

export interface Report {
  from: number;
  to: number;
  wallHours: number;
  busyHours: number;
  units: number;
  unitsPerBusyHour: number | null;
  testFiles: number;
  testFilesPerBusyHour: number | null;
  medianWaitMs: number | null;
  medianSlowdown: number | null;
  reruns: number;
  rerunsPassed: number;
  forced: number;
  abandoned: number;
  /** Steps stopped to free memory and run again. */
  requeued: number;
  /** Attempts at signoff and check steps; one that was stopped and run again is one. */
  steps: number;
  brakedMs: Record<string, number>;
  /** Whole-machine busy cores over every sample that measured them; null with none. */
  busyCores: { median: number; p95: number; overShare: number | null } | null;
  /** The machine's cores, as the latest record that names them has it. */
  cores: number | null;
  /** Median of the running units' cores added together, over samples taken while a unit waited. */
  coresWhileWaiting: number | null;
  /** Waiting time added up over the waiting units, by the kind of reason each was given. */
  waitMsByReason: Record<string, number>;
  /** Signoff and check jobs in which two steps or more ran; null with none. */
  runs: { count: number; medianMs: number; medianLongestStepMs: number } | null;
  byLabel: {
    repo: string;
    label: string;
    runs: number;
    medianDurationMs: number;
    peakBytes: number | null;
    peakCores: number | null;
  }[];
}

type Grant = Extract<LogRecord, { type: 'grant' }>;
type Release = Extract<LogRecord, { type: 'release' }>;

const HOUR_MS = 3_600_000;
const MIB = 1024 * 1024;
/** The share of the machine's cores above which a sample counts in `overShare`. */
const BUSY_SHARE = 0.8;

/** Total length of the union of the intervals, in ms. */
function unionMs(intervals: [number, number][]): number {
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let current: [number, number] | null = null;
  for (const [s, e] of intervals) {
    if (current !== null && s <= current[1]) {
      current[1] = Math.max(current[1], e);
    } else {
      if (current !== null) total += current[1] - current[0];
      current = [s, e];
    }
  }
  return current === null ? total : total + current[1] - current[0];
}

/** Null for no values. `over` counts the values above the line; null if there is no line. */
function summariseBusy(values: readonly number[], over: number | null): Report['busyCores'] {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: median(sorted)!,
    p95: sorted[Math.ceil((95 * sorted.length) / 100) - 1]!,
    overShare: over === null ? null : over / sorted.length
  };
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * What the queue did while units waited. A decision is logged only when the admitted unit, the
 * brakes or the set of waiting units change, so each unit's reason holds until the next decision.
 */
function whileWaiting(
  all: readonly LogRecord[]
): Pick<Report, 'coresWhileWaiting' | 'waitMsByReason'> {
  const inUse: number[] = [];
  const waitMsByReason: Record<string, number> = {};
  // The waiting units, each with the kind of its reason; undefined where the log gives none.
  let waiting = new Map<string, string | undefined>();
  let since = 0;
  let last = 0;
  const countTo = (at: number): void => {
    const length = at - since;
    since = at;
    if (length <= 0) return;
    for (const kind of waiting.values()) {
      if (kind !== undefined) waitMsByReason[kind] = (waitMsByReason[kind] ?? 0) + length;
    }
  };

  for (const r of all) {
    switch (r.type) {
      case 'decision':
        countTo(r.at);
        waiting = new Map(
          (r.input?.waiting ?? [])
            .filter((u) => u.id !== r.decision?.admit)
            .map((u) => [u.id, r.decision?.reasons?.[u.id]?.kind])
        );
        break;
      case 'forced':
        countTo(r.at);
        waiting.delete(r.unitId);
        break;
      case 'scheduler-stop':
        countTo(r.at);
        waiting.clear();
        break;
      // A scheduler that left no stop was last known to run at its last record.
      case 'scheduler-start':
        countTo(last);
        waiting.clear();
        break;
      case 'sample': {
        if (waiting.size === 0 || !Array.isArray(r.trees)) break;
        const cores = r.trees.map((t) => t.cores);
        // A unit's first sample has no rate yet; the sum without it would be too low.
        if (!cores.every((c) => typeof c === 'number')) break;
        inUse.push(cores.reduce((sum, c) => sum + c, 0));
        break;
      }
      default:
        break;
    }
    last = r.at;
  }
  countTo(last);
  return { coresWhileWaiting: median(inUse), waitMsByReason };
}

/** Joined by job, so a job that sends one request and one that sends a request per step agree. */
function summariseRuns(all: readonly LogRecord[]): Report['runs'] {
  interface Run {
    from: number;
    to: number;
    /** Steps that ran, by key: a rerun is the same step. */
    steps: Set<string>;
    longestMs: number;
    held: number;
  }
  const byJob = new Map<string, Run>();
  const byRequest = new Map<string, Run>();
  const byGrant = new Map<string, { run: Run; step: string }>();
  for (const r of all) {
    if (r.type === 'enqueue') {
      const { jobId, origin, requestId } = r.request ?? {};
      if (typeof jobId !== 'string' || (origin !== 'signoff' && origin !== 'check')) continue;
      const run = byJob.get(jobId) ?? {
        from: r.at,
        to: r.at,
        steps: new Set<string>(),
        longestMs: 0,
        held: 0
      };
      byJob.set(jobId, run);
      byRequest.set(requestId, run);
    } else if (r.type === 'grant') {
      const run = byRequest.get(r.requestId);
      if (run === undefined) continue;
      run.held++;
      const key = r.unit?.key;
      byGrant.set(r.grantId, { run, step: JSON.stringify([key?.label, key?.variant]) });
    } else if (r.type === 'release') {
      const grant = byGrant.get(r.grantId);
      if (grant === undefined) continue;
      byGrant.delete(r.grantId);
      const { run, step } = grant;
      run.held--;
      run.to = r.at;
      run.steps.add(step);
      // A stopped step's time says nothing about how long the step takes.
      if (r.outcome?.state === 'requeued') continue;
      run.longestMs = Math.max(run.longestMs, r.outcome?.durationMs ?? 0);
    }
  }
  // A step still held is one whose end the log does not show, so neither is the run's.
  const runs = [...byJob.values()].filter((run) => run.steps.size >= 2 && run.held === 0);
  if (runs.length === 0) return null;
  return {
    count: runs.length,
    medianMs: median(runs.map((run) => run.to - run.from))!,
    medianLongestStepMs: median(runs.map((run) => run.longestMs))!
  };
}

export function buildReport(records: Iterable<LogRecord>): Report {
  const all = [...records];
  const history = createHistory();
  for (const r of all) history.observe(r);

  const from = all[0]?.at ?? 0;
  const to = all[all.length - 1]?.at ?? 0;

  const grants = new Map<string, Grant>();
  const open = new Map<string, number>();
  const intervals: [number, number][] = [];
  const waits: number[] = [];
  const counted: { grant: Grant; release: Release }[] = [];
  const slowdownCandidates: { grant: Grant; release: Release }[] = [];
  const brakedMs: Record<string, number> = {};
  let testFiles = 0;
  let reruns = 0;
  let rerunsPassed = 0;
  let forced = 0;
  let abandoned = 0;
  let requeued = 0;
  const steps = new Set<string>();
  const busy: number[] = [];
  let busyOver = 0;
  // The machine's cores, as the latest record that names them does; null before the first one.
  let cores: number | null = null;
  // Samples seen before any record named the cores; they take the first count that follows.
  let uncounted: number[] = [];
  const countOver = (values: readonly number[], of: number): void => {
    busyOver += values.filter((v) => v > BUSY_SHARE * of).length;
  };
  const nameCores = (named: unknown): void => {
    if (typeof named !== 'number') return;
    cores = named;
    countOver(uncounted, named);
    uncounted = [];
  };
  // The open braked interval: the decision that began it and the signals it names.
  let brakedOpen: { at: number; names: string[] } | null = null;
  // A decision, a scheduler-stop, a scheduler-start or the last record ends the open interval.
  const closeBraked = (at: number): void => {
    if (brakedOpen === null) return;
    const length = at - brakedOpen.at;
    if (length > 0) {
      for (const name of brakedOpen.names) brakedMs[name] = (brakedMs[name] ?? 0) + length;
    }
    brakedOpen = null;
  };

  for (const r of all) {
    switch (r.type) {
      case 'grant':
        grants.set(r.grantId, r);
        open.set(r.grantId, r.at);
        waits.push(r.waitMs);
        if (r.attempt === 2) reruns++;
        if (r.origin === 'signoff' || r.origin === 'check') {
          steps.add(JSON.stringify([r.requestId, r.unitIndex, r.attempt]));
        }
        break;
      case 'release': {
        const g = grants.get(r.grantId);
        if (g === undefined) break;
        grants.delete(r.grantId);
        const began = open.get(r.grantId);
        if (began !== undefined) {
          intervals.push([began, r.at]);
          open.delete(r.grantId);
        }
        if (g.attempt === 2 && r.outcome.state === 'passed') rerunsPassed++;
        if (r.outcome.state === 'abandoned') abandoned++;
        if (r.outcome.state === 'requeued') {
          requeued++;
          // Its second grant counts the rerun.
          if (g.attempt === 2) reruns--;
        }
        if (isSample(r.outcome)) counted.push({ grant: g, release: r });
        if (r.outcome.state === 'passed' && r.coRan)
          slowdownCandidates.push({ grant: g, release: r });
        break;
      }
      // A stop or start ends the busy time of every open grant; a release that follows it still
      // counts the unit (above) but adds no interval.
      case 'scheduler-stop':
      case 'scheduler-start':
        if (r.type === 'scheduler-start') nameCores(r.machine.cores);
        // A stop or start also ends a braked interval.
        closeBraked(r.at);
        for (const began of open.values()) intervals.push([began, r.at]);
        open.clear();
        break;
      case 'sample': {
        const value = r.sample.busyCores;
        if (typeof value !== 'number') break;
        busy.push(value);
        if (cores === null) uncounted.push(value);
        else countOver([value], cores);
        break;
      }
      case 'telemetry':
        for (const t of r.records) if (t.type === 'file') testFiles++;
        break;
      case 'forced':
        forced++;
        break;
      case 'decision':
        nameCores(r.input?.machine?.cores);
        closeBraked(r.at);
        if (r.decision.braked.length > 0) brakedOpen = { at: r.at, names: r.decision.braked };
        break;
      default:
        break;
    }
  }
  closeBraked(to);
  for (const began of open.values()) intervals.push([began, to]);

  const busyHours = unionMs(intervals) / HOUR_MS;
  const rate = (count: number): number | null => (busyHours === 0 ? null : count / busyHours);

  const ratios: number[] = [];
  for (const { grant, release } of slowdownCandidates) {
    // Never reaches the variant fallback: each candidate is a sample of its exact key, so
    // history.estimate answers from that key's own window.
    const solo = history.estimate(grant.unit.key)?.soloDurationMs;
    if (solo === null || solo === undefined || solo === 0) continue;
    ratios.push(release.outcome.durationMs / solo);
  }

  const groups = new Map<string, { repo: string; label: string; releases: Release[] }>();
  for (const { grant, release } of counted) {
    const { repo, label } = grant.unit.key;
    const id = JSON.stringify([repo, label]);
    const group = groups.get(id) ?? { repo, label, releases: [] };
    group.releases.push(release);
    groups.set(id, group);
  }
  const byLabel = [...groups.values()]
    .map((g) => {
      const peaks = g.releases.map(samplePeak).filter((p): p is number => p !== null);
      const peakCores = g.releases
        .map((r) => r.peakCores)
        .filter((c): c is number => typeof c === 'number');
      return {
        repo: g.repo,
        label: g.label,
        runs: g.releases.length,
        medianDurationMs: median(g.releases.map((r) => r.outcome.durationMs))!,
        peakBytes: peaks.length > 0 ? Math.max(...peaks) : null,
        peakCores: median(peakCores)
      };
    })
    .sort((a, b) => b.runs - a.runs || byCodeUnit(a.repo, b.repo) || byCodeUnit(a.label, b.label));

  return {
    from,
    to,
    wallHours: (to - from) / HOUR_MS,
    busyHours,
    units: counted.length,
    unitsPerBusyHour: rate(counted.length),
    testFiles,
    testFilesPerBusyHour: rate(testFiles),
    medianWaitMs: median(waits),
    medianSlowdown: median(ratios),
    reruns,
    rerunsPassed,
    forced,
    abandoned,
    requeued,
    steps: steps.size,
    brakedMs,
    // With no count named, every sample is still uncounted.
    busyCores: summariseBusy(busy, cores === null ? null : busyOver),
    cores,
    ...whileWaiting(all),
    runs: summariseRuns(all),
    byLabel
  };
}

const num = (value: number | null, digits: number): string =>
  value === null ? 'n/a' : value.toFixed(digits);
const seconds = (ms: number | null): string => (ms === null ? 'n/a' : `${Math.round(ms / 1000)} s`);
const mib = (bytes: number | null): string =>
  bytes === null ? 'n/a' : `${Math.round(bytes / MIB)} MiB`;

const percent = (share: number | null): string =>
  share === null ? 'n/a' : `${Math.round(share * 100)}%`;
const busyLine = (busy: Report['busyCores']): string =>
  busy === null
    ? 'machine cores n/a'
    : `machine cores median ${busy.median.toFixed(1)}, p95 ${busy.p95.toFixed(1)}, over 80% in ${percent(busy.overShare)} of samples`;

const inUseLine = (median: number | null, cores: number | null): string =>
  median === null
    ? 'cores in use while work waits n/a'
    : `cores in use while work waits, median ${median.toFixed(1)} of ${cores ?? 'n/a'}`;
const runsLine = (runs: Report['runs']): string =>
  runs === null
    ? 'runs n/a'
    : `runs ${runs.count}, median ${seconds(runs.medianMs)}, longest step ${seconds(runs.medianLongestStepMs)}`;

export function formatReport(report: Report): string {
  const lines = [
    `scheduler report ${new Date(report.from).toISOString()} to ${new Date(report.to).toISOString()}`,
    `wall ${report.wallHours.toFixed(1)} h, busy ${report.busyHours.toFixed(1)} h`,
    `units ${report.units} (${num(report.unitsPerBusyHour, 1)} per busy hour)`,
    `test files ${report.testFiles} (${num(report.testFilesPerBusyHour, 1)} per busy hour)`,
    `median wait ${seconds(report.medianWaitMs)}`,
    `median slowdown ${num(report.medianSlowdown, 2)}`,
    `reruns ${report.reruns} (${report.rerunsPassed} passed)`,
    `forced ${report.forced}`,
    `abandoned ${report.abandoned}`,
    `requeued ${report.requeued} of ${report.steps} steps`,
    busyLine(report.busyCores),
    inUseLine(report.coresWhileWaiting, report.cores),
    runsLine(report.runs)
  ];
  const waits = Object.entries(report.waitMsByReason).sort(
    (a, b) => b[1] - a[1] || byCodeUnit(a[0], b[0])
  );
  if (waits.length === 0) lines.push('waited n/a');
  for (const [reason, ms] of waits) lines.push(`waited ${reason} ${seconds(ms)}`);
  for (const [name, ms] of Object.entries(report.brakedMs)) {
    lines.push(`braked ${name} ${seconds(ms)}`);
  }
  if (report.byLabel.length > 0) {
    lines.push('by label');
    for (const g of report.byLabel) {
      lines.push(
        `  ${g.repo} ${g.label}: ${g.runs} runs, median ${seconds(g.medianDurationMs)}, peak ${mib(g.peakBytes)}, ${num(g.peakCores, 1)} cores`
      );
    }
  }
  return lines.join('\n');
}
