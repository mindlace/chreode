import { describe, expect, it } from 'vitest';
import { fakePolicy } from '../contract/fakes.js';
import type { PolicyInput, Probe, TreeSample, UnitOutcome } from '../contract/index.js';
import { FIRST_TICK_MS } from './sampling.js';
import { harness, type TestClient } from './testing.js';

const STEP = { origin: 'signoff', mayRequeue: true } as const;
const TEN_SECONDS = FIRST_TICK_MS + 10_000;

/** Admits everything at once, on a machine whose pressure level the test sets. */
function pressed() {
  const now = { level: 4 as 1 | 2 | 4 };
  const trees = new Map<string, Partial<TreeSample>>();
  const inputs: PolicyInput[] = [];
  const probe: Probe = {
    machine: () =>
      Promise.resolve({
        at: h.now(),
        loadAvg1: 1,
        pressureLevel: now.level,
        swapUsedBytes: 0,
        swapOutPages: 0,
        compressorBytes: 0,
        freeBytes: 8e9,
        kernelCpuMs: null,
        kernelCores: null
      }),
    trees: () =>
      Promise.resolve(
        [...trees].map(([grantId, over]) => ({
          grantId,
          at: h.now(),
          processes: 1,
          rssBytes: 1,
          footprintBytes: null,
          cpuMs: null,
          ...over
        }))
      )
  };
  const policy = fakePolicy((input) => {
    inputs.push(input);
    return { admit: input.waiting[0]?.id ?? null };
  });
  const h = harness({ policy, probe });
  /** A client of its own that holds one grant. */
  const hold = (opts: Parameters<TestClient['enqueue']>[1] = STEP) => {
    const c = h.client();
    c.hello();
    const requestId = c.enqueue([{}], opts);
    const want = () => c.want(requestId);
    want();
    return {
      want,
      grantId: () => c.grants().at(-1)!.grantId,
      asked: () => c.sent.flatMap((m) => (m.type === 'requeue' ? [m.grantId] : [])),
      errors: () => c.sent.filter((m) => m.type === 'error'),
      release: (state: UnitOutcome['state']) =>
        c.send({
          type: 'release',
          grantId: c.grants().at(-1)!.grantId,
          outcome: { state, exitCode: null, durationMs: 1 }
        })
    };
  };
  return { h, now, trees, inputs, hold };
}

describe('stopping a step when memory runs out', () => {
  it('stops the newest step after ten seconds of critical pressure, and logs it', async () => {
    const { h, trees, hold } = pressed();
    const first = hold();
    const second = hold();
    trees.set(second.grantId(), { footprintBytes: 700 });
    await h.advance(TEN_SECONDS - 1);
    expect(second.asked()).toEqual([]);
    await h.advance(1);
    expect(second.asked()).toEqual([second.grantId()]);
    expect(first.asked()).toEqual([]);
    expect(h.records('requeue')).toEqual([
      { v: 1, at: h.now(), type: 'requeue', grantId: second.grantId(), footprintBytes: 700 }
    ]);
  });

  it('starts the ten seconds again after a sample that is not critical', async () => {
    const { h, now, hold } = pressed();
    hold();
    const second = hold();
    await h.advance(FIRST_TICK_MS + 6000);
    now.level = 2;
    await h.advance(2000);
    now.level = 4;
    await h.advance(10_000);
    expect(second.asked()).toEqual([]);
    await h.advance(2000);
    expect(second.asked()).toHaveLength(1);
  });

  it('passes over a command and the step of an older client, however new', async () => {
    const { h, hold } = pressed();
    const step = hold();
    const older = hold({ origin: 'signoff' });
    const run = hold({ origin: 'run' });
    await h.advance(TEN_SECONDS + 30_000);
    expect(step.asked()).toHaveLength(1);
    expect([...older.asked(), ...run.asked()]).toEqual([]);
  });

  it('never stops the only job', async () => {
    const { h, hold } = pressed();
    const only = hold();
    await h.advance(TEN_SECONDS + 30_000);
    expect(only.asked()).toEqual([]);
  });

  it('asks the next one ten seconds later, and leaves one that it has not asked', async () => {
    const { h, hold } = pressed();
    const first = hold();
    const second = hold();
    const third = hold();
    await h.advance(TEN_SECONDS + 9000);
    expect([first, second, third].map((s) => s.asked().length)).toEqual([0, 0, 1]);
    await h.advance(1000);
    expect([first, second, third].map((s) => s.asked().length)).toEqual([0, 1, 1]);
    await h.advance(30_000);
    expect(first.asked()).toEqual([]);
  });

  it('stops a step once, and expects it to need the memory it had reached', async () => {
    const { h, trees, inputs, hold } = pressed();
    const command = hold({ origin: 'run' });
    const step = hold();
    trees.set(step.grantId(), { rssBytes: 900, footprintBytes: 700 });
    await h.advance(TEN_SECONDS);
    expect(step.asked()).toHaveLength(1);
    step.release('requeued');
    step.want();
    expect(step.errors()).toEqual([]);
    expect(inputs.flatMap((i) => i.waiting).at(-1)).toMatchObject({ minBytes: 700 });
    await h.advance(30_000);
    expect(step.asked()).toHaveLength(1);
    expect(command.asked()).toEqual([]);
    const running = inputs.at(-1)!.running;
    expect(running.map((u) => u.minBytes)).toEqual([undefined, 700]);
  });

  it('refuses a mayRequeue that is not a boolean', () => {
    const { h } = pressed();
    const c = h.client();
    c.hello();
    c.enqueue([{}], { mayRequeue: 'yes' as unknown as boolean });
    expect(c.sent.at(-1)).toMatchObject({ type: 'error', code: 'bad-message' });
  });
});
