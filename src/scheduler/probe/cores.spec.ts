import { describe, expect, it } from 'vitest';
import { coresState, type CoresState } from './cores.js';
import type { PsRow } from './parse.js';

/** Rows of one tree from pid to cpu time. */
const rows = (cpu: Record<number, number>): PsRow[] =>
  Object.entries(cpu).map(([pid, cpuMs]) => ({
    pid: Number(pid),
    ppid: 1,
    pgid: 1,
    rssKb: 1,
    cpuMs
  }));

/** A state that has seen `cpu` for grant g at time 0. */
function after(cpu: Record<number, number>): CoresState {
  const state = coresState();
  state.read('g', 0, rows(cpu));
  return state;
}

describe('coresState', () => {
  it('gives null for the first sample, so earlier CPU never counts', () => {
    const state = coresState();
    expect(state.read('g', 100, rows({ 10: 1000 }))).toBeNull();
    expect(state.read('g', 2100, rows({ 10: 3000 }))).toBe(1);
  });

  it('sums the growth of each process', () => {
    expect(after({ 10: 1000, 11: 500 }).read('g', 2000, rows({ 10: 3000, 11: 4500 }))).toBe(3);
  });

  it('counts only the remaining growth when a worker has ended', () => {
    const state = after({ 10: 1000, 11: 60_000 });
    expect(state.read('g', 2000, rows({ 10: 3000 }))).toBe(1);
    expect(state.read('g', 4000, rows({}))).toBe(0);
  });

  it('counts a new process whole', () => {
    expect(after({ 10: 1000 }).read('g', 2000, rows({ 10: 1000, 11: 3000 }))).toBe(1.5);
  });

  it('counts a process whole when its pid was used again', () => {
    expect(after({ 10: 1000, 11: 9000 }).read('g', 2000, rows({ 10: 1000, 11: 4000 }))).toBe(2);
  });

  it('measures across a ps that failed', () => {
    const state = after({ 10: 1000 });
    expect(state.read('g', 2000, null)).toBeNull();
    expect(state.read('g', 4000, rows({ 10: 9000 }))).toBe(2);
  });

  it('keeps the baseline when no time passed', () => {
    const state = after({ 10: 1000 });
    expect(state.read('g', 0, rows({ 10: 1500 }))).toBeNull();
    expect(state.read('g', 2000, rows({ 10: 3000 }))).toBe(1);
  });

  it('starts again when the clock went back', () => {
    const state = coresState();
    state.read('g', 5000, rows({ 10: 1000 }));
    expect(state.read('g', 1000, rows({ 10: 2000 }))).toBeNull();
    expect(state.read('g', 3000, rows({ 10: 4000 }))).toBe(1);
  });

  it('keeps grants apart, and forgets those not named', () => {
    const state = after({ 10: 1000 });
    expect(state.read('h', 0, rows({ 20: 0 }))).toBeNull();
    state.keep(['h']);
    expect(state.read('g', 2000, rows({ 10: 3000 }))).toBeNull();
    expect(state.read('h', 2000, rows({ 20: 4000 }))).toBe(2);
  });
});
