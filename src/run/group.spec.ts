import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forwardToGroup } from './group.js';

const PID = 424242;

/** Forward one SIGINT, then dispose, and return what `process.kill` was called with. */
function interruptThenDispose(target: 'group' | 'process') {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  const signals = new EventEmitter();
  const forwarding = forwardToGroup({ pid: PID }, signals, target);
  signals.emit('SIGINT');
  forwarding.dispose();
  return { calls: kill.mock.calls, signals };
}

describe('forwardToGroup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('group: forwards SIGTERM to the group, and on dispose reaps it with SIGKILL', () => {
    const { calls, signals } = interruptThenDispose('group');
    expect(calls).toEqual([
      [-PID, 'SIGTERM'],
      [-PID, 'SIGKILL']
    ]);
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('process: forwards SIGTERM to the process, and on dispose signals nothing more', () => {
    const { calls, signals } = interruptThenDispose('process');
    expect(calls).toEqual([[PID, 'SIGTERM']]);
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('twelve at once share one listener, each hears the signal, and the last takes it away', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const signals = new EventEmitter();
    const steps = Array.from({ length: 12 }, (_, i) => forwardToGroup({ pid: PID + i }, signals));
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    signals.emit('SIGTERM');
    expect(kill).toHaveBeenCalledTimes(12);
    steps[0]!.dispose();
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    for (const step of steps) step.dispose();
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  });
});
