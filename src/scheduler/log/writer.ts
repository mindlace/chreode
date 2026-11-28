import { join } from 'node:path';
import type { LogRecord, LogWriter } from '../contract/index.js';
import { resolveLogDeps, utcDay, type LogDeps } from './deps.js';

export function openLog(dir: string, deps?: Partial<LogDeps>): LogWriter {
  const { fs, error } = resolveLogDeps(deps);
  let written = false;
  let reported = false;
  return {
    append(record: LogRecord): void {
      let file = dir;
      try {
        file = join(dir, utcDay(record.at) + '.jsonl');
        if (!written) fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(file, JSON.stringify(record) + '\n');
        written = true;
      } catch (e) {
        if (reported) return;
        reported = true;
        try {
          error(
            `[chreode] scheduler log: cannot write ${file}: ${e instanceof Error ? e.message : String(e)}`
          );
        } catch {
          // append never throws, even when the error sink does
        }
      }
    },
    close(): Promise<void> {
      return Promise.resolve();
    }
  };
}
