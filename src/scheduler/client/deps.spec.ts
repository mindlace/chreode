import { describe, expect, it, vi } from 'vitest';
import { resolveDeps } from './deps.js';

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
});
