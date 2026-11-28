import { describe, expect, it, vi } from 'vitest';
import { fileLock } from '../../lock/machine-lock.js';
import { resolveDeps } from './deps.js';

const fs = vi.hoisted(() => ({ reads: 0, fail: false }));

vi.mock('../../lock/machine-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lock/machine-lock.js')>();
  return { ...actual, fileLock: vi.fn(actual.fileLock) };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    fs.reads++;
    if (fs.fail) throw new Error('EACCES');
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

describe('resolveDeps', () => {
  it('gives real defaults', () => {
    const deps = resolveDeps();
    expect(deps.maxWaitMs).toBe(3_600_000);
    expect(deps.signal).toBeNull();
    expect(deps.pid).toBe(process.pid);
    expect(deps.env).toBe(process.env);
    expect(deps.chreodeVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(deps.newId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(deps.newId()).not.toBe(deps.newId());
    expect(() => deps.onWait('x')).not.toThrow();
  });

  it('logs to stdout by default', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    resolveDeps().log('[chreode] hi');
    expect(spy).toHaveBeenCalledWith('[chreode] hi');
    spy.mockRestore();
  });

  it('keeps an override', () => expect(resolveDeps({ maxWaitMs: 5 }).maxWaitMs).toBe(5));

  it('ignores an undefined override', () =>
    expect(resolveDeps({ maxWaitMs: undefined }).maxWaitMs).toBe(3_600_000));

  it('builds the default lock with the resolved log', () => {
    const lock = resolveDeps({ log: () => {} }).lock('/tmp/x.lock');
    expect(typeof lock.acquire).toBe('function');
  });

  it('builds the fall-back lock with the label machine and the spec hint', () => {
    const log = (): void => {};
    resolveDeps({ log }).lock('/tmp/s/leader.lock');
    expect(fileLock).toHaveBeenLastCalledWith({
      label: 'machine',
      lockPath: '/tmp/s/leader.lock',
      hint: 'The holder is the chreode scheduler or another chreode run on this machine (any repo). Do not kill it; wait it out.',
      log
    });
  });

  it('keeps a given chreodeVersion without reading the package file', () => {
    const before = fs.reads;
    expect(resolveDeps({ chreodeVersion: '1.2.3' }).chreodeVersion).toBe('1.2.3');
    expect(fs.reads).toBe(before);
  });

  it('falls back to 0.0.0 when the package file cannot be read', () => {
    fs.fail = true;
    try {
      expect(resolveDeps().chreodeVersion).toBe('0.0.0');
    } finally {
      fs.fail = false;
    }
  });
});
