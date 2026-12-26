import { describe, expect, it } from 'vitest';
import * as contract from './index.js';

describe('contract constants', () => {
  it('match the interface rows', () => {
    expect(contract.PROTOCOL).toBe(1);
    expect(contract.ENV).toEqual({
      grant: 'CHREODE_GRANT',
      telemetry: 'CHREODE_TELEMETRY',
      schedulerDir: 'CHREODE_SCHEDULER_DIR',
      lockPath: 'CHREODE_LOCK_PATH',
      noScheduler: 'CHREODE_NO_SCHEDULER',
      job: 'CHREODE_JOB',
      cores: 'CHREODE_CORES'
    });
    expect(contract.RERUN_DRAIN_MS).toBe(600_000);
    expect(contract.IDLE_EXIT_MS).toBe(60_000);
    expect(contract.HOLDER_CHECK_MS).toBe(2_000);
    expect(contract.STALL_MS).toBe(30_000);
    expect(contract.EXIT_PENDING).toBe(75);
    expect(contract.JOB_RETENTION_MS).toBe(604_800_000);
    expect(contract.HOOK_COMMAND).toContain('chreode hook');
    expect(contract.OLD_HOOK_COMMANDS).toEqual(['npx --no-install chreode hook']);
    expect(contract.HOOK_EVENTS).toEqual(['PreToolUse', 'SessionStart', 'SubagentStart']);
    expect(contract.LIFECYCLE_SCRIPTS).toEqual([
      'preinstall',
      'install',
      'postinstall',
      'prepublish',
      'preprepare',
      'prepare',
      'postprepare',
      'prepack',
      'postpack',
      'prepublishOnly',
      'publish',
      'postpublish',
      'dependencies'
    ]);
  });

  it('has three distinct error classes that carry a message', () => {
    const classes = [
      contract.SchedulerWaitTimeout,
      contract.SchedulerCancelled,
      contract.JobRefused
    ];
    for (const Class of classes) {
      const err = new Class('why');
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe('why');
      expect(classes.filter((Other) => err instanceof Other)).toEqual([Class]);
    }
  });
});
