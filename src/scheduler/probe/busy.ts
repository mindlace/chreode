import type { ProbeDeps } from './deps.js';

export interface BusyState {
  /**
   * The cores' worth of CPU used since the last reading, which this one replaces. Null when
   * cpus() gives nothing or a time fell, or when it lists other cores than this process may use,
   * as in a container that sees its host's; with no time passed, the last rate. Never throws.
   */
  read(): number | null;
}

interface Reading {
  cores: number;
  busy: number;
  total: number;
}

type Os = Pick<ProbeDeps['os'], 'cpus' | 'availableParallelism'>;

function reading(os: Os): Reading | null {
  try {
    const list = os.cpus();
    if (list.length === 0 || list.length !== os.availableParallelism()) return null;
    let busy = 0;
    let idle = 0;
    for (const { times } of list) {
      busy += times.user + times.nice + times.sys + times.irq;
      idle += times.idle;
    }
    return { cores: list.length, busy, total: busy + idle };
  } catch {
    return null;
  }
}

/** Takes the first reading now, so the first read() already has something to compare with. */
export function busyState(os: Os): BusyState {
  let last = reading(os);
  let rate: number | null = null;
  return {
    read() {
      const next = reading(os);
      if (!next || !last) {
        rate = null;
      } else {
        const busy = next.busy - last.busy;
        const total = next.total - last.total;
        if (busy < 0 || total < 0) rate = null;
        else if (total > 0) rate = (next.cores * busy) / total;
      }
      last = next;
      return rate;
    }
  };
}
