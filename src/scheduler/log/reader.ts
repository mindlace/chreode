import { join } from 'node:path';
import type { LogRecord } from '../contract/index.js';
import { resolveLogDeps, utcDay, type LogDeps } from './deps.js';

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function* readLogLines(
  dir: string,
  since: number | undefined,
  deps: LogDeps
): Iterable<string> {
  let names: string[];
  try {
    names = deps.fs.readdirSync(dir).map(String);
  } catch {
    return;
  }
  const first = since === undefined ? undefined : utcDay(since);
  const days = names
    .filter((n) => {
      const m = DAY_FILE.exec(n);
      return m !== null && (first === undefined || m[1]! >= first);
    })
    .sort();
  for (const name of days) {
    let text: string;
    try {
      text = String(deps.fs.readFileSync(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    for (const l of text.split('\n')) if (l !== '') yield l;
  }
}

export function* readLog(
  dir: string,
  opts: { since?: number } = {},
  deps?: Partial<LogDeps>
): Iterable<LogRecord> {
  const since = opts.since;
  for (const l of readLogLines(dir, since, resolveLogDeps(deps))) {
    let v: unknown;
    try {
      v = JSON.parse(l);
    } catch {
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    const r = v as { v?: unknown; at?: unknown };
    if (r.v !== 1) continue;
    if (since !== undefined && !(typeof r.at === 'number' && r.at >= since)) continue;
    yield v as LogRecord;
  }
}
