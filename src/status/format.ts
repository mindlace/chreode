import { describeWait } from '../scheduler/contract/index.js';
import type { Origin, SchedulerStatus } from '../scheduler/contract/index.js';

const PRESSURE: Record<1 | 2 | 4, string> = { 1: 'normal', 2: 'warning', 4: 'critical' };

/** A size in gigabytes (power of 1000) with one decimal place; null reads as unknown. */
export function formatBytes(bytes: number | null): string {
  return bytes === null ? 'unknown' : `${(bytes / 1e9).toFixed(1)} GB`;
}

/** The two largest of d, h, m, s, whole and rounded down, the second padded to two digits. */
export function formatElapsed(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  if (days > 0) return `${days}d${pad(hours)}h`;
  if (hours > 0) return `${hours}h${pad(minutes)}m`;
  if (minutes > 0) return `${minutes}m${pad(seconds)}s`;
  return `${seconds}s`;
}

const origin = (o: Origin, jobId: string | null): string =>
  jobId === null ? `(${o})` : `(${o}, job ${jobId})`;

/** The text form of a scheduler status, one line per entry, with no trailing newline. */
export function formatStatus(status: SchedulerStatus, now: number): string {
  let head = `scheduler pid ${status.schedulerPid}, policy ${status.policy}`;
  const { sample } = status;
  head += sample
    ? `, load ${sample.loadAvg1.toFixed(2)}, pressure ${PRESSURE[sample.pressureLevel]}, swap ${formatBytes(sample.swapUsedBytes)}`
    : ', no machine sample yet';
  if (status.braked.length > 0) head += `, braked: ${status.braked.join(', ')}`;

  const lines = [head];
  if (status.running.length === 0) lines.push('nothing running');
  else {
    lines.push('running:');
    for (const r of status.running) {
      lines.push(
        `  ${r.unit.key.repo} ${r.unit.key.label} ${origin(r.origin, r.jobId)} ` +
          `${formatElapsed(now - r.grantedAt)}, ${formatBytes(r.footprintBytes)}, ${r.unit.cwd}`
      );
    }
  }
  if (status.waiting.length === 0) lines.push('nothing waiting');
  else {
    lines.push('waiting:');
    status.waiting.forEach((w, i) => {
      lines.push(
        `  ${i + 1}. ${w.unit.key.repo} ${w.unit.key.label} ${origin(w.origin, w.jobId)} ` +
          `${formatElapsed(now - w.enqueuedAt)}, ${describeWait(w.reason)}`
      );
    });
  }
  return lines.join('\n');
}
