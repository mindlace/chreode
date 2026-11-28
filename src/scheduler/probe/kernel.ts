export interface KernelState {
  /** Both null until stored; cores null until a rate has been worked out. */
  read(): { kernelCpuMs: number | null; kernelCores: number | null };
  /**
   * Always replaces the stored reading. A rate is worked out only when `at` is later than the
   * stored reading's and `cpuMs` is not lower; otherwise the stored rate stays as it was.
   */
  store(cpuMs: number, at: number): void;
}

export function kernelState(): KernelState {
  let last: { cpuMs: number; at: number } | null = null;
  let cores: number | null = null;
  return {
    read: () => ({ kernelCpuMs: last?.cpuMs ?? null, kernelCores: cores }),
    store(cpuMs, at) {
      if (last && at > last.at && cpuMs >= last.cpuMs) {
        cores = (cpuMs - last.cpuMs) / (at - last.at);
      }
      last = { cpuMs, at };
    }
  };
}
