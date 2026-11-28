import type { History, LogRecord, LogWriter } from '../contract/index.js';

export function openLog(_dir: string): LogWriter {
  throw new Error('not implemented: openLog');
}

export function readLog(_dir: string, _opts?: { since?: number }): Iterable<LogRecord> {
  throw new Error('not implemented: readLog');
}

export function loadHistory(_logDir: string, _opts?: { days?: number }): History {
  throw new Error('not implemented: loadHistory');
}
