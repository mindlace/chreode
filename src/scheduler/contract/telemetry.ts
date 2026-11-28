import type { FlakeEvent } from '../../flakes/log.js';

export type TelemetryRecord =
  | {
      type: 'file';
      runner: 'vitest' | 'playwright';
      project: string;
      file: string;
      durationMs: number;
      tests: number;
      failed: number;
      retried: number;
    }
  | { type: 'failure'; event: FlakeEvent };
