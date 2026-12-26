import { describe, expect, it } from 'vitest';
import { busyState } from './busy.js';
import type { ProbeDeps } from './deps.js';

type Cpus = ReturnType<ProbeDeps['os']['cpus']>;

/** A core that has spent `busy` ms working, split over every busy time, and `idle` ms idle. */
const core = (busy: number, idle: number): Cpus[number] => ({
  times: { user: busy - 300, nice: 100, sys: 150, irq: 50, idle }
});

/** Each call gives the next reading; an Error is thrown. */
function state(...readings: Array<Cpus | Error>) {
  let calls = 0;
  const cpus = (): Cpus => {
    const reading = readings[calls++]!;
    if (reading instanceof Error) throw reading;
    return reading;
  };
  const busy = busyState({ cpus, availableParallelism: () => 2 });
  return { busy, calls: () => calls };
}

const A = [core(1_000, 1_000), core(1_000, 1_000)];
// core 1 is busy 1500 of 2000 ms since A, core 2 busy 500 of 2000 ms
const B = [core(2_500, 1_500), core(1_500, 2_500)];
// both cores busy the whole 2000 ms since B
const C = [core(4_500, 1_500), core(3_500, 2_500)];

describe('busyState', () => {
  it('takes a first reading when created', () => {
    expect(state(A).calls()).toBe(1);
  });

  it('gives the busy share of the time since the last reading, in cores', () => {
    const { busy } = state(A, B, C);
    expect(busy.read()).toBe(1);
    expect(busy.read()).toBe(2);
  });

  it('keeps the last rate for a reading equal to the last', () => {
    const { busy } = state(A, B, B);
    busy.read();
    expect(busy.read()).toBe(1);
  });

  it('gives null for an equal reading when there is no rate yet', () => {
    expect(state(A, A).busy.read()).toBeNull();
  });

  it('gives null when the total time fell, and replaces the reading', () => {
    // idle falls by more than busy rises
    const fell = [core(3_000, 100), core(2_000, 1_100)];
    const next = [core(4_000, 1_100), core(3_000, 2_100)];
    const { busy } = state(A, B, fell, next);
    busy.read();
    expect(busy.read()).toBeNull();
    expect(busy.read()).toBe(1);
  });

  it('gives null when the busy time fell, and replaces the reading', () => {
    const fell = [core(2_000, 5_000), core(1_000, 6_000)];
    const next = [core(3_000, 6_000), core(2_000, 7_000)];
    const { busy } = state(A, B, fell, next);
    busy.read();
    expect(busy.read()).toBeNull();
    expect(busy.read()).toBe(1);
  });

  it.each([
    ['gives no cores', []],
    ['throws', new Error('boom')]
  ])('gives null when cpus() %s, and a rate again after two good readings', (_, bad) => {
    const { busy } = state(A, B, bad, B, C);
    busy.read();
    expect(busy.read()).toBeNull();
    expect(busy.read()).toBeNull();
    expect(busy.read()).toBe(2);
  });

  it('does not throw when the first reading fails', () => {
    const { busy } = state(new Error('boom'), A, B);
    expect(busy.read()).toBeNull();
    expect(busy.read()).toBe(1);
  });

  it("gives null where cpus() lists the host's cores and not those available", () => {
    let available = 1;
    const readings = [A, B, C, A, B];
    const busy = busyState({
      cpus: () => readings.shift()!,
      availableParallelism: () => available
    });
    expect(busy.read()).toBeNull();
    expect(busy.read()).toBeNull();
    available = 2;
    expect(busy.read()).toBeNull();
    expect(busy.read()).toBe(1);
  });
});
