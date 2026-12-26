import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { attempt, defaultRun, resolveDeps, shareInFlight, treesKey } from './deps.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

type Callback = (error: Error | null, stdout: string, stderr: string) => void;
const mockExec = vi.mocked(execFile) as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockExec.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('defaultRun', () => {
  const start = () => {
    const promise = defaultRun('ps', ['-x']);
    const call = mockExec.mock.calls[0]!;
    return { promise, call, callback: call[call.length - 1] as Callback };
  };

  it('calls execFile with utf8 and a 5 s timeout', () => {
    const { call } = start();
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(call[0]).toBe('ps');
    expect(call[1]).toEqual(['-x']);
    expect(call[2]).toMatchObject({ encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 });
    expect(call[2]).toHaveProperty('timeout', 5000);
    expect(typeof call[call.length - 1]).toBe('function');
  });

  it('runs the command with LC_ALL set to C over an inherited value, keeping the rest', () => {
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    vi.stubEnv('PROBE_SPEC_INHERITED', 'kept');
    const { call } = start();
    const env = (call[2] as { env: NodeJS.ProcessEnv }).env;
    expect(env.LC_ALL).toBe('C');
    expect(env.PROBE_SPEC_INHERITED).toBe('kept');
  });

  it('resolves to stdout', async () => {
    const { promise, callback } = start();
    callback(null, 'out', '');
    expect(await promise).toBe('out');
  });

  it('rejects when the command fails', async () => {
    const { promise, callback } = start();
    callback(new Error('exit 1'), '', 'bad');
    await expect(promise).rejects.toThrow('exit 1');
  });
});

describe('resolveDeps', () => {
  it('keeps what is given and fills the rest', () => {
    const deps = resolveDeps({ now: () => 5 });
    expect(deps.now()).toBe(5);
    expect(deps.run).toBe(defaultRun);
    expect(typeof deps.os.loadavg).toBe('function');
    expect(typeof deps.os.freemem).toBe('function');
    expect(typeof deps.os.cpus).toBe('function');
    expect(typeof deps.os.availableParallelism).toBe('function');
  });
});

describe('shareInFlight', () => {
  const setup = () => {
    const pending: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
    const fn = vi.fn(
      (_n: number) =>
        new Promise<string>((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    return { pending, fn, shared: shareInFlight(fn, String) };
  };

  it('returns the same promise for an equal key while in flight', () => {
    const { fn, shared } = setup();
    const a = shared(1);
    const b = shared(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it('calls again for a different key', () => {
    const { fn, shared } = setup();
    shared(1);
    shared(2);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('calls again once the first has settled', async () => {
    const { fn, pending, shared } = setup();
    const first = shared(1);
    pending[0]!.resolve('a');
    await first;
    shared(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('shares a rejected call and forgets it once it rejects', async () => {
    const { fn, pending, shared } = setup();
    const a = shared(1);
    const b = shared(1);
    expect(a).toBe(b);
    pending[0]!.reject(new Error('boom'));
    await expect(a).rejects.toThrow('boom');
    shared(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('attempt', () => {
  it('resolves the value of the promise the thunk returns', async () => {
    expect(await attempt(() => Promise.resolve('out'))).toBe('out');
  });

  it('gives null for a rejection', async () => {
    expect(await attempt(() => Promise.reject(new Error('boom')))).toBeNull();
  });

  it('gives null for a synchronous throw', async () => {
    expect(
      await attempt(() => {
        throw new Error('boom');
      })
    ).toBeNull();
  });

  it('calls the thunk synchronously', () => {
    const fn = vi.fn(() => Promise.resolve('out'));
    void attempt(fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('treesKey', () => {
  const roots = [
    { grantId: 'a', rootPid: 1, pgid: 1 },
    { grantId: 'b', rootPid: 2, pgid: 2 }
  ];

  it('is equal for equal roots in a different array', () => {
    expect(
      treesKey(
        roots.map((r) => ({ ...r })),
        { footprint: true }
      )
    ).toBe(treesKey(roots, { footprint: true }));
  });

  it('differs for a different footprint', () => {
    expect(treesKey(roots, { footprint: true })).not.toBe(treesKey(roots, { footprint: false }));
  });

  it('depends on the order of the roots', () => {
    expect(treesKey([...roots].reverse(), { footprint: true })).not.toBe(
      treesKey(roots, { footprint: true })
    );
  });
});
