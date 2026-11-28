import { describe, expect, it } from 'vitest';
import { kernelState } from './kernel.js';

describe('kernelState', () => {
  it('is null until a reading is stored', () => {
    expect(kernelState().read()).toEqual({ kernelCpuMs: null, kernelCores: null });
  });

  it('works out a rate from consecutive readings and keeps it', () => {
    const k = kernelState();
    k.store(45_842_000, 1_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_842_000, kernelCores: null });
    k.store(45_845_000, 3_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });
    expect(k.read()).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });
  });

  it('works out zero when the CPU time did not rise', () => {
    const k = kernelState();
    k.store(45_842_000, 1_000);
    k.store(45_845_000, 3_000);
    k.store(45_845_000, 5_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 0 });
  });

  it('keeps the rate but replaces the reading when the new one is not later', () => {
    const k = kernelState();
    k.store(45_845_000, 1_000);
    k.store(45_845_000, 5_000);
    k.store(45_846_000, 5_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_846_000, kernelCores: 0 });
    k.store(45_847_000, 4_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_847_000, kernelCores: 0 });
  });

  it('keeps the rate but replaces the reading when the CPU time is lower', () => {
    const k = kernelState();
    k.store(45_845_000, 1_000);
    k.store(45_845_000, 5_000);
    k.store(45_840_000, 6_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_840_000, kernelCores: 0 });
  });

  it('leaves the rate null when the second reading does not qualify', () => {
    const k = kernelState();
    k.store(100, 1_000);
    k.store(200, 1_000);
    expect(k.read()).toEqual({ kernelCpuMs: 200, kernelCores: null });
  });
});

describe('kernelState sequence', () => {
  it('follows the whole kernel_task sequence on one state', () => {
    const k = kernelState();
    expect(k.read()).toEqual({ kernelCpuMs: null, kernelCores: null });
    k.store(45_842_000, 1_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_842_000, kernelCores: null });
    k.store(45_845_000, 3_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });
    expect(k.read()).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 1.5 });
    k.store(45_845_000, 5_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_845_000, kernelCores: 0 });
    k.store(45_846_000, 5_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_846_000, kernelCores: 0 });
    k.store(45_847_000, 4_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_847_000, kernelCores: 0 });
    k.store(45_840_000, 6_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_840_000, kernelCores: 0 });
    k.store(45_842_000, 7_000);
    expect(k.read()).toEqual({ kernelCpuMs: 45_842_000, kernelCores: 2 });
  });
});
