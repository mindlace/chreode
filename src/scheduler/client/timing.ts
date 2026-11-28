export const TIMED_OUT: unique symbol = Symbol('timed-out');
export const SLICE_MS = 250;

export function within<T>(
  work: Promise<T>,
  ms: number,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> }
): Promise<T | typeof TIMED_OUT> {
  const deadline = clock.now() + ms;
  return new Promise((resolve, reject) => {
    let settled = false;
    work.then(
      (value) => {
        settled = true;
        resolve(value);
      },
      (error: unknown) => {
        settled = true;
        reject(error);
      }
    );
    const tick = (): void => {
      if (settled) return;
      const left = deadline - clock.now();
      if (left <= 0) {
        settled = true;
        resolve(TIMED_OUT);
        return;
      }
      void clock.sleep(Math.min(SLICE_MS, left)).then(tick);
    };
    tick();
  });
}

export function aborted(signal: AbortSignal | null): Promise<void> {
  if (signal === null) return new Promise<void>(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
