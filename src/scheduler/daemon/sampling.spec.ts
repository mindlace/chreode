import { describe, expect, it } from 'vitest';
import { fakePolicy, fakeProbe } from '../contract/fakes.js';
import {
  STALL_MS,
  type MachineSample,
  type PolicyInput,
  type Probe,
  type SchedulerMessage,
  type TreeRoot,
  type TreeSample
} from '../contract/index.js';
import { OUTSIDE_WINDOW_MS } from './cpu.js';
import { FIRST_TICK_MS } from './sampling.js';
import { harness, type Harness } from './testing.js';

const machine = (at: number): MachineSample => ({
  at,
  loadAvg1: 1,
  pressureLevel: 1,
  swapUsedBytes: 0,
  swapOutPages: 0,
  compressorBytes: 0,
  freeBytes: 8e9,
  kernelCpuMs: null,
  kernelCores: null
});

const tree = (
  rssBytes: number,
  footprintBytes: number | null,
  cpuMs: number | null
): TreeSample => ({
  grantId: 'g1',
  at: 0,
  processes: 3,
  rssBytes,
  footprintBytes,
  cpuMs
});

interface Call {
  roots: readonly TreeRoot[];
  footprint: boolean;
}

/** A probe that records each trees call and answers from `answer`. */
function recordingProbe(answer: (call: Call, n: number) => TreeSample[] = () => []): {
  probe: Probe;
  calls: Call[];
  machines: number;
} {
  const calls: Call[] = [];
  const rec = { calls, machines: 0, probe: null as unknown as Probe };
  rec.probe = {
    machine: () => {
      rec.machines += 1;
      return Promise.resolve(machine(rec.machines));
    },
    trees: (roots, opts) => {
      const call = { roots: [...roots], footprint: opts.footprint };
      calls.push(call);
      return Promise.resolve(answer(call, calls.length));
    }
  };
  return rec;
}

const never = fakePolicy(() => ({ admit: null }));

describe('sampling', () => {
  it('keeps peaks and the last cpu time, and logs them on release', async () => {
    const probe = fakeProbe({
      machine: [machine(1)],
      trees: [[tree(100, null, 10)], [tree(300, 500, 20)], [tree(200, 400, 30)]]
    });
    const h = harness({ probe });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    a.send({ type: 'started', grantId: 'g1', rootPid: 500, pgid: 500 });
    await h.advance(6000);
    a.send({
      type: 'release',
      grantId: 'g1',
      outcome: { state: 'passed', exitCode: 0, durationMs: 6000 }
    });
    expect(h.records('sample')).toHaveLength(3);
    expect(h.records('release')[0]).toMatchObject({
      peakFootprintBytes: 500,
      peakRssBytes: 300,
      cpuMs: 30
    });
  });

  it('ends a holder-pid grant as exited when its process is gone', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    h.alive.add(777);
    a.want(ra, 0, { holderPid: 777 });
    a.drop();
    await h.advance(2000);
    expect(h.records('release')).toEqual([]);
    h.alive.delete(777);
    await h.advance(2000);
    expect(h.records('release')[0]?.outcome).toEqual({
      state: 'exited',
      exitCode: null,
      durationMs: 2500
    });
  });

  it('does not tick while idle', async () => {
    const rec = recordingProbe();
    const h = harness({ probe: rec.probe });
    await h.advance(10_000);
    expect(h.records('sample')).toEqual([]);
    expect(rec.calls).toEqual([]);
    expect(rec.machines).toBe(0);
  });

  it('ticks every two seconds while a want is pending or a grant is held, and stops after', async () => {
    const h = harness({ policy: never });
    const a = h.client();
    a.hello();
    const ra = a.enqueue();
    a.want(ra, 0);
    await h.advance(6000);
    expect(h.records('sample')).toHaveLength(3);
    a.send({ type: 'cancel', requestId: ra });
    await h.advance(10_000);
    expect(h.records('sample')).toHaveLength(3);
  });

  it('ticks while a grant is held', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(4000);
    expect(h.records('sample')).toHaveLength(2);
  });

  it('asks for footprint on every fifth tick', async () => {
    const rec = recordingProbe();
    const h = harness({ probe: rec.probe, policy: never });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(20_000);
    expect(rec.calls.map((c) => c.footprint)).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      false,
      true
    ]);
  });

  it('samples a holder-pid grant without started', async () => {
    const rec = recordingProbe();
    const h = harness({ probe: rec.probe });
    h.alive.add(777);
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0, { holderPid: 777 });
    await h.advance(2000);
    expect(rec.calls[0]?.roots).toEqual([{ grantId: 'g1', rootPid: 777, pgid: null }]);
  });

  it('does not sample a grant that has no tree root', async () => {
    const rec = recordingProbe();
    const h = harness({ probe: rec.probe });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(2000);
    expect(rec.calls[0]?.roots).toEqual([]);
  });

  it('replaces the tree root on a later started and carries the peaks on', async () => {
    const rec = recordingProbe((_call, n) => (n === 1 ? [tree(900, 800, 5)] : [tree(100, 100, 6)]));
    const h = harness({ probe: rec.probe });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    a.send({ type: 'started', grantId: 'g1', rootPid: 500, pgid: 500 });
    await h.advance(2000);
    a.send({ type: 'started', grantId: 'g1', rootPid: 600, pgid: null });
    await h.advance(2000);
    expect(rec.calls[0]?.roots).toEqual([{ grantId: 'g1', rootPid: 500, pgid: 500 }]);
    expect(rec.calls[1]?.roots).toEqual([{ grantId: 'g1', rootPid: 600, pgid: null }]);
    a.send({
      type: 'release',
      grantId: 'g1',
      outcome: { state: 'passed', exitCode: 0, durationMs: 4000 }
    });
    expect(h.records('release')[0]).toMatchObject({
      peakFootprintBytes: 800,
      peakRssBytes: 900,
      cpuMs: 6
    });
  });

  it('gives the policy the last two machine samples', async () => {
    const inputs: PolicyInput[] = [];
    const policy = fakePolicy((i) => {
      inputs.push(i);
      return { admit: null };
    });
    const probe = fakeProbe({ machine: [machine(1), machine(2)] });
    const h = harness({ policy, probe });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    await h.advance(4000);
    const last = inputs.at(-1);
    expect(last?.sample).toEqual(machine(2));
    expect(last?.previousSample).toEqual(machine(1));
  });

  it('ends each tick with the admission step', async () => {
    let calls = 0;
    const policy = fakePolicy((i) => {
      if (i.waiting.length > 0) calls += 1;
      if (calls === 1) throw new Error('boom');
      return { admit: i.waiting[0]?.id ?? null };
    });
    const h = harness({ policy });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    expect(a.grants()).toEqual([]);
    await h.advance(2000);
    expect(a.grants()).toHaveLength(1);
  });

  it('does not start a tick while one is running', async () => {
    let resolve: (s: MachineSample) => void = () => {};
    let machines = 0;
    const probe: Probe = {
      machine: () => {
        machines += 1;
        return new Promise((r) => {
          resolve = r;
        });
      },
      trees: () => Promise.resolve([])
    };
    const h = harness({ probe });
    const first = h.core.tick();
    const second = h.core.tick();
    await h.advance(0);
    expect(machines).toBe(1);
    resolve(machine(1));
    await Promise.all([first, second]);
    expect(h.records('sample')).toHaveLength(1);
  });

  it('reports a probe that rejects and keeps ticking', async () => {
    let calls = 0;
    const probe: Probe = {
      machine: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('no probe'))
          : Promise.resolve(machine(calls));
      },
      trees: () => Promise.resolve([])
    };
    let decided = 0;
    const policy = fakePolicy(() => {
      decided += 1;
      return { admit: null };
    });
    const h = harness({ probe, policy });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    const before = decided;
    await h.advance(2000);
    expect(h.errors).toHaveLength(1);
    expect(h.records('sample')).toHaveLength(0);
    expect(decided).toBeGreaterThan(before);
    await h.advance(2000);
    expect(h.errors).toHaveLength(1);
    expect(h.records('sample')).toHaveLength(1);
  });

  it('shows running grants in status', async () => {
    const h = harness({ probe: fakeProbe({ machine: [machine(7)] }) });
    const a = h.client();
    a.hello();
    const ra = a.enqueue([{}], { origin: 'check', jobId: 'j1' });
    a.want(ra, 0);
    await h.advance(2000);
    a.send({ type: 'status' });
    const status = (a.sent.at(-1) as Extract<SchedulerMessage, { type: 'status' }>).status;
    expect(status.running).toHaveLength(1);
    expect(status.running[0]).toMatchObject({
      grantId: 'g1',
      origin: 'check',
      jobId: 'j1',
      grantedAt: 1_000_000,
      footprintBytes: null
    });
    expect(status.running[0]?.unit.key.label).toBe('u1');
    expect(status.sample).toEqual(machine(7));
  });

  it('shows the latest measured footprint in status', async () => {
    const rec = recordingProbe((call) => [tree(10, call.footprint ? 500 : null, null)]);
    const h = harness({ probe: rec.probe });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    a.send({ type: 'started', grantId: 'g1', rootPid: 500, pgid: null });
    const footprint = (): number | null => {
      a.send({ type: 'status' });
      const status = (a.sent.at(-1) as Extract<SchedulerMessage, { type: 'status' }>).status;
      return status.running[0]?.footprintBytes ?? null;
    };
    await h.advance(8000);
    expect(footprint()).toBeNull();
    await h.advance(2000);
    expect(footprint()).toBe(500);
    await h.advance(2000);
    expect(footprint()).toBe(500);
    a.send({ type: 'started', grantId: 'g1', rootPid: 501, pgid: null });
    expect(footprint()).toBe(500);
  });

  it('forces the first candidate when the policy always throws, driven by the tick alone', async () => {
    const policy = fakePolicy(() => {
      throw new Error('always');
    });
    const h = harness({ policy });
    const a = h.client();
    a.hello();
    a.want(a.enqueue(), 0);
    expect(a.grants()).toEqual([]);
    await h.advance(FIRST_TICK_MS + STALL_MS);
    expect(a.grants()).toHaveLength(1);
    expect(h.records('forced')).toHaveLength(1);
    expect(h.records('forced')[0]?.unitId).toBe('r1:0:1');
  });

  it('a holder-pid grant whose connection has closed cannot be released by another connection, and ends as exited when its holder is gone', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    h.alive.add(777);
    a.want(a.enqueue(), 0, { holderPid: 777 });
    a.drop();
    const b = h.client();
    b.hello(200);
    b.send({
      type: 'release',
      grantId: 'g1',
      outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
    });
    expect(b.sent.at(-1)).toMatchObject({ type: 'error', code: 'unknown-grant' });
    expect(h.records('release')).toEqual([]);
    h.alive.delete(777);
    await h.advance(2000);
    expect(h.records('release')).toHaveLength(1);
    expect(h.records('release')[0]?.outcome.state).toBe('exited');
    expect(a.sent.some((m) => m.type === 'released')).toBe(false);
    expect(b.sent.some((m) => m.type === 'released')).toBe(false);
  });

  it('sends no released when a holder-pid grant ends as exited on an open connection', async () => {
    const h = harness();
    const a = h.client();
    a.hello();
    h.alive.add(777);
    a.want(a.enqueue(), 0, { holderPid: 777 });
    a.take();
    h.alive.delete(777);
    await h.advance(2000);
    expect(h.records('release')[0]?.outcome.state).toBe('exited');
    expect(a.closed).toBe(false);
    expect(a.sent.some((m) => m.type === 'released')).toBe(false);
  });

  it("keeps a grant's tree root when another connection sends started for it", async () => {
    const rec = recordingProbe();
    const h = harness({ probe: rec.probe });
    const a = h.client();
    a.hello();
    const b = h.client();
    b.hello(200);
    a.want(a.enqueue(), 0);
    a.send({ type: 'started', grantId: 'g1', rootPid: 500, pgid: 500 });
    b.send({ type: 'started', grantId: 'g1', rootPid: 999, pgid: null });
    expect(b.sent.at(-1)).toMatchObject({ type: 'error', code: 'unknown-grant' });
    await h.advance(2000);
    expect(rec.calls[0]?.roots).toEqual([{ grantId: 'g1', rootPid: 500, pgid: 500 }]);
  });
});

describe('cpu', () => {
  /** What the next tick finds: the machine's busy cores, and each unit's cpu time so far. */
  interface World {
    busy: number | null | undefined;
    cpuMs: Record<string, number | null>;
  }

  /** A harness whose probe reads `world` with the harness's clock, and that keeps the inputs. */
  function measured(busy: World['busy'] = null): {
    h: Harness;
    world: World;
    inputs: PolicyInput[];
  } {
    const world: World = { busy, cpuMs: {} };
    const inputs: PolicyInput[] = [];
    const probe: Probe = {
      machine: () => {
        const { busy } = world;
        const base = machine(h.now());
        return Promise.resolve(busy === undefined ? base : { ...base, busyCores: busy });
      },
      trees: (roots) =>
        Promise.resolve(
          roots.map((r) => ({
            ...tree(1, null, world.cpuMs[r.grantId] ?? null),
            grantId: r.grantId,
            at: h.now()
          }))
        )
    };
    const policy = fakePolicy((i) => {
      inputs.push(i);
      return { admit: i.waiting[0]?.id ?? null };
    });
    const h: Harness = harness({ probe, policy });
    return { h, world, inputs };
  }

  /** One client with one granted unit; `end` releases it. */
  function unit(h: Harness, grantId: string, started = true): { end(): void } {
    const c = h.client();
    c.hello();
    c.want(c.enqueue(), 0);
    if (started) c.send({ type: 'started', grantId, rootPid: 500, pgid: null });
    return {
      end: () => {
        c.send({
          type: 'release',
          grantId,
          outcome: { state: 'passed', exitCode: 0, durationMs: 1 }
        });
      }
    };
  }

  it("measures a unit's first rate from its grant, and each later one from the sample before", async () => {
    const { h, world, inputs } = measured();
    unit(h, 'g1');
    expect(inputs.at(-1)?.running[0]?.liveCores).toBeNull();
    world.cpuMs = { g1: 1000 };
    await h.advance(FIRST_TICK_MS);
    expect(inputs.at(-1)?.running[0]?.liveCores).toBe(2);
    world.cpuMs = { g1: 9000 };
    await h.advance(2000);
    expect(inputs.at(-1)?.running[0]?.liveCores).toBe(4);
  });

  it('measures across a sample with no cpu time, and keeps the live cores through it', async () => {
    const { h, world, inputs } = measured();
    const a = unit(h, 'g1');
    world.cpuMs = { g1: 1000 };
    await h.advance(FIRST_TICK_MS);
    world.cpuMs = { g1: null };
    await h.advance(2000);
    expect(inputs.at(-1)?.running[0]?.liveCores).toBe(2);
    world.cpuMs = { g1: 13_000 };
    await h.advance(2000);
    expect(inputs.at(-1)?.running[0]?.liveCores).toBe(3);
    a.end();
    expect(h.records('release')[0]?.peakCores).toBe(3);
  });

  it('logs the near-peak cores on release', async () => {
    const { h, world } = measured();
    const a = unit(h, 'g1');
    let cpuMs = 0;
    await h.advance(FIRST_TICK_MS);
    // Ten rates: 1 to 9 cores, then a spike of 100 that near-peak leaves out.
    world.cpuMs = { g1: 0 };
    for (const cores of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      cpuMs += cores * (cores === 1 ? 2500 : 2000);
      world.cpuMs = { g1: cpuMs };
      await h.advance(2000);
    }
    world.cpuMs = { g1: cpuMs + 200_000 };
    await h.advance(2000);
    a.end();
    expect(h.records('release')[0]?.peakCores).toBe(9);
  });

  it('logs null near-peak cores for a unit that was never sampled', () => {
    const { h } = measured();
    unit(h, 'g1').end();
    expect(h.records('release')[0]?.peakCores).toBeNull();
  });

  it('gives the policy the cores used outside its units, and null before the first tick', async () => {
    const { h, world, inputs } = measured(10);
    unit(h, 'g1');
    expect(inputs.at(-1)?.outsideCores).toBeNull();
    world.cpuMs = { g1: 1500 };
    await h.advance(FIRST_TICK_MS);
    expect(inputs.at(-1)?.outsideCores).toBe(7);
    expect(inputs.at(-1)?.running[0]?.liveCores).toBe(3);
  });

  it('never goes below 0', async () => {
    const { h, world, inputs } = measured(2);
    unit(h, 'g1');
    world.cpuMs = { g1: 1500 };
    await h.advance(FIRST_TICK_MS);
    expect(inputs.at(-1)?.outsideCores).toBe(0);
  });

  it('does not take a unit that has just ended for outside work', async () => {
    const { h, world, inputs } = measured(10);
    const a = unit(h, 'g1');
    world.cpuMs = { g1: 1500 };
    await h.advance(FIRST_TICK_MS);
    a.end();
    unit(h, 'g2');
    world.cpuMs = { g2: 0 };
    await h.advance(2000);
    expect(inputs.at(-1)?.outsideCores).toBe(7);
    await h.advance(2000);
    expect(inputs.at(-1)?.outsideCores).toBe(8.5);
  });

  it('skips the readings on both sides of a unit that ends while the probe answers', async () => {
    const { h, world, inputs } = measured(10);
    const a = unit(h, 'g1');
    world.cpuMs = { g1: 1500 };
    await h.advance(FIRST_TICK_MS);
    unit(h, 'g2');
    world.cpuMs = { g1: 7500, g2: 0 };
    const ticking = h.core.tick();
    a.end();
    await ticking;
    expect(inputs.at(-1)?.outsideCores).toBe(7);
    await h.advance(2000);
    expect(inputs.at(-1)?.outsideCores).toBe(7);
    await h.advance(2000);
    expect(inputs.at(-1)?.outsideCores).toBe(8.5);
  });

  it('stores no reading while a held unit has no live cores yet', async () => {
    const { h, world, inputs } = measured(10);
    unit(h, 'g1', false);
    await h.advance(FIRST_TICK_MS);
    expect(inputs.at(-1)?.outsideCores).toBeNull();
    unit(h, 'g2');
    world.cpuMs = { g2: 1000 };
    await h.advance(2000);
    expect(inputs.at(-1)?.outsideCores).toBeNull();
  });

  for (const busy of [null, undefined]) {
    it(`counts outside work as 0 when the machine's cpu use is ${busy}`, async () => {
      const { h, world, inputs } = measured(busy);
      unit(h, 'g1');
      world.cpuMs = { g1: 1500 };
      await h.advance(FIRST_TICK_MS);
      expect(inputs.at(-1)?.outsideCores).toBe(0);
    });
  }

  it('averages the newest five readings', async () => {
    const { h, world, inputs } = measured(100);
    unit(h, 'g1');
    world.cpuMs = { g1: 0 };
    await h.advance(FIRST_TICK_MS);
    for (const busy of [1, 2, 3, 4, 5]) {
      world.busy = busy;
      await h.advance(2000);
    }
    expect(inputs.at(-1)?.outsideCores).toBe(3);
  });

  it('forgets readings older than the window', async () => {
    const { h, world, inputs } = measured(10);
    const a = unit(h, 'g1');
    world.cpuMs = { g1: 0 };
    await h.advance(FIRST_TICK_MS);
    expect(inputs.at(-1)?.outsideCores).toBe(10);
    a.end();
    await h.advance(OUTSIDE_WINDOW_MS + 1);
    unit(h, 'g2');
    expect(inputs.at(-1)?.outsideCores).toBeNull();
  });

  it('ticks soon after the first want, then every two seconds', async () => {
    const { h } = measured();
    unit(h, 'g1');
    await h.advance(FIRST_TICK_MS - 1);
    expect(h.records('sample')).toHaveLength(0);
    await h.advance(1);
    expect(h.records('sample')).toHaveLength(1);
    await h.advance(1999);
    expect(h.records('sample')).toHaveLength(1);
    await h.advance(1);
    expect(h.records('sample')).toHaveLength(2);
  });

  it('ticks soon after a want that finds the last sample old, and not after a fresh one', async () => {
    const { h } = measured();
    const a = unit(h, 'g1');
    await h.advance(FIRST_TICK_MS);
    a.end();
    // The timer set by the first tick runs out with nothing to do.
    await h.advance(2000);
    const b = unit(h, 'g2');
    await h.advance(1999);
    expect(h.records('sample')).toHaveLength(1);
    await h.advance(1);
    expect(h.records('sample')).toHaveLength(2);
    b.end();
    await h.advance(OUTSIDE_WINDOW_MS + 1);
    unit(h, 'g3');
    await h.advance(FIRST_TICK_MS);
    expect(h.records('sample')).toHaveLength(3);
  });
});
