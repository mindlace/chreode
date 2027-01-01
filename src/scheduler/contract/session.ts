import type { UnitOutcome } from './protocol.js';

export type SessionMode = 'scheduled' | 'inherited' | 'serial-fallback';

export interface Grant {
  id: string;
  env: Record<string, string>;
  started(rootPid: number, pgid: number | null): void;
  /** Calls `fn` when the scheduler asks for the unit to be stopped and run again, at once if it
   *  already has. Never called without a scheduler or inside another grant. */
  onRequeue(fn: () => void): void;
  release(outcome: UnitOutcome): Promise<{ coRan: boolean }>;
}

export interface Session {
  mode: SessionMode;
  acquire(
    unitIndex: number,
    opts?: { attempt?: 1 | 2; exclusive?: boolean; maxWaitMs?: number }
  ): Promise<Grant>;
  close(): Promise<void>;
}

export interface SessionDeps {
  env: NodeJS.ProcessEnv;
  log: (m: string) => void;
  onWait: (text: string | null) => void;
  maxWaitMs: number;
  signal: AbortSignal | null;
}

export class SchedulerWaitTimeout extends Error {}
export class SchedulerCancelled extends Error {}
