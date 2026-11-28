import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runShell } from './exec.js';

const scratch = () => join(mkdtempSync(join(tmpdir(), 'chreode-exec-')), 'out');

describe('runShell', () => {
  it('resolves when the command exits 0, with the given environment', async () => {
    await expect(
      runShell('test "$CHREODE_X" = 1', { ...process.env, CHREODE_X: '1' }, () => {})
    ).resolves.toBeUndefined();
  });

  it('rejects on a non-zero exit', async () => {
    await expect(runShell('exit 3', process.env, () => {})).rejects.toBeInstanceOf(Error);
  });

  it('rejects when the command is killed by a signal', async () => {
    await expect(runShell('kill -TERM $$', process.env, () => {})).rejects.toBeInstanceOf(Error);
  });

  it('calls onSpawn once with the pid, which is also the process group', async () => {
    const out = scratch();
    const pids: number[] = [];
    await runShell(
      `echo $$ $(ps -o pgid= -p $$) > ${out}`,
      process.env,
      (pid) => void pids.push(pid)
    );
    const [pid, pgid] = readFileSync(out, 'utf8').trim().split(/\s+/).map(Number);
    expect(pids).toEqual([pid]);
    expect(pgid).toBe(pid);
  });

  it('forwards a signal from the injected source to the group, and leaves no listener on it', async () => {
    const signals = new EventEmitter();
    // setImmediate: runShell has registered its listeners by the time its caller's turn ends.
    const pending = runShell(
      'sleep 30',
      process.env,
      () => void setImmediate(() => signals.emit('SIGINT')),
      signals
    );
    await expect(pending).rejects.toBeInstanceOf(Error);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('leaves no listener after a clean exit', async () => {
    const signals = new EventEmitter();
    await runShell('exit 0', process.env, () => {}, signals);
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  });

  describe('with ownGroup false', () => {
    it("keeps the command in the caller's process group", async () => {
      const out = scratch();
      const pids: number[] = [];
      await runShell(
        `echo $$ $(ps -o pgid= -p $$) $(ps -o pgid= -p ${process.pid}) > ${out}`,
        process.env,
        (pid) => void pids.push(pid),
        undefined,
        false
      );
      const [pid, pgid, callerPgid] = readFileSync(out, 'utf8').trim().split(/\s+/).map(Number);
      expect(pids).toEqual([pid]);
      expect(pgid).toBe(callerPgid);
      expect(pgid).not.toBe(pid);
    });

    it('forwards a signal from the injected source to the command, and leaves no listener on it', async () => {
      const signals = new EventEmitter();
      // exec: the shell becomes sleep, so the one process signalled is the whole command.
      const pending = runShell(
        'exec sleep 30',
        process.env,
        () => void setImmediate(() => signals.emit('SIGINT')),
        signals,
        false
      );
      await expect(pending).rejects.toThrow(/killed by SIGTERM/);
      expect(signals.listenerCount('SIGINT')).toBe(0);
      expect(signals.listenerCount('SIGTERM')).toBe(0);
    });
  });
});
