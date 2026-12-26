export interface MachineSample {
  at: number;
  loadAvg1: number;
  pressureLevel: 1 | 2 | 4;
  swapUsedBytes: number | null;
  swapOutPages: number | null;
  compressorBytes: number | null;
  freeBytes: number;
  kernelCpuMs: number | null;
  kernelCores: number | null;
  /** Cores' worth of CPU the whole machine used since the sample before. */
  busyCores?: number | null;
}

export interface TreeRoot {
  grantId: string;
  rootPid: number;
  pgid: number | null;
}

export interface TreeSample {
  grantId: string;
  at: number;
  processes: number;
  rssBytes: number;
  footprintBytes: number | null;
  cpuMs: number | null;
}

export interface Probe {
  machine(): Promise<MachineSample>;
  trees(roots: readonly TreeRoot[], opts: { footprint: boolean }): Promise<TreeSample[]>;
}
