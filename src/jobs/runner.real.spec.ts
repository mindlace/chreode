import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createJobs } from './index.js';
import { sink } from './testing.js';

const TSX = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./runner.fixture.ts', import.meta.url));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chreode-jobs-'));
  vi.stubEnv('CHREODE_SCHEDULER_DIR', dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function realJobs() {
  return createJobs({
    spawnRunner: (id, spec, outputFd) => {
      const child = spawn(TSX, [FIXTURE, id], {
        detached: true,
        cwd: spec.cwd,
        env: { ...spec.env, CHREODE_JOB: id },
        stdio: ['ignore', outputFd, outputFd]
      });
      child.on('error', () => {});
      child.unref();
      if (child.pid === undefined) throw new Error('fixture did not start');
      return child.pid;
    }
  });
}

it('runs a real detached job runner to the end', async () => {
  const api = realJobs();
  const { job, joined } = await api.submitJob({
    kind: 'run',
    cwd: dir,
    argv: ['--label', 'x', '--', 'true'],
    head: null,
    env: { ...process.env }
  });
  expect(joined).toBe(false);
  const out = sink();
  const done = await api.watchJob(job.id, { waitMs: null, out });
  expect(done).toMatchObject({ state: 'passed', exitCode: 0, waitingFor: null });
  expect(job.runnerPid).toEqual(expect.any(Number));
  expect(done.runnerPid).toEqual(expect.any(Number));
  expect(out.text()).toContain('fixture ran run --label x --no-detach -- true');
  expect(readFileSync(join(dir, 'jobs', job.id, 'runner.pid'), 'utf8')).toBe(String(job.runnerPid));
});

it('a job that cancels itself ends the command it is running', async () => {
  const api = realJobs();
  const argv = ['--', 'cancel-itself'];
  const env = { ...process.env };
  const { job } = await api.submitJob({ kind: 'run', cwd: dir, argv, head: null, env });
  const out = sink();
  const done = await api.watchJob(job.id, { waitMs: null, out });
  expect(done).toMatchObject({ state: 'cancelled', exitCode: 130 });
  expect(out.text()).toContain('[chreode] cancelled: the fixture asked\n');
  expect(out.text()).toContain('was killed by SIGTERM');
});
