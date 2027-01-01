import { waitLine } from '../scheduler/client/scheduled.js';

/** What a run waits for, put together from what each of its steps waits for. */
export interface RunWaits {
  /** The session of step `index` says what it waits for; null when its wait is over. */
  heard(index: number, text: string | null): void;
  /** Step `index` has its grant and runs. */
  started(index: number): void;
  /** Step `index` neither waits nor runs any more. */
  ended(index: number): void;
}

/**
 * Passes on one text: null while any step runs, otherwise that of the first waiting step, whose
 * line is printed too. Each only when it changes.
 */
export function runWaits(
  labels: readonly string[],
  onWait: (text: string | null) => void,
  log: (m: string) => void
): RunWaits {
  const running = new Set<number>();
  const texts = new Map<number, string | null>();
  let told: string | null = null;

  const line = (): { text: string; line: string } | null => {
    // A null text is a step about to start: its session has the grant, the run not yet.
    if (running.size > 0 || [...texts.values()].includes(null)) return null;
    const first = Math.min(...texts.keys());
    const text = texts.get(first);
    return text == null ? null : { text, line: waitLine(labels[first] ?? '', text) };
  };
  const refresh = (): void => {
    const now = line();
    if ((now?.line ?? null) === told) return;
    told = now?.line ?? null;
    onWait(now?.text ?? null);
    if (now !== null) log(now.line);
  };

  return {
    heard(index, text) {
      texts.set(index, text);
      refresh();
    },
    started(index) {
      running.add(index);
      texts.delete(index);
      refresh();
    },
    ended(index) {
      running.delete(index);
      texts.delete(index);
      refresh();
    }
  };
}
