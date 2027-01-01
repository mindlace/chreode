import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeExec, type Response } from '../../test/support/fake-exec.js';
import { resolveTiming, type ResolvedConfig } from '../config/types.js';
import type { FlakeEvent } from '../flakes/log.js';
import type { Exec } from '../run/exec.js';
import type {
  RunContext,
  RunReport,
  ScheduledRunDeps,
  Session,
  StepResult,
  UnitSpec
} from '../scheduler/contract/index.js';
import { fakeSession, memoryJobs, type FakeSession } from '../scheduler/contract/fakes.js';
import type { PlannedStep } from '../signoff/plan.js';
import {
  checkCommand,
  runCheck,
  type CheckCommandDeps,
  type CheckDeps,
  type CheckOptions
} from './index.js';

const CONFIG: ResolvedConfig = {
  baseBranch: 'main',
  statusContext: 'chreode/signoff',
  afterMerge: null,
  stderrAllowlist: [],
  protection: {},
  flakes: null,
  burnIn: null,
  timing: resolveTiming(),
  versionBumpTriggers: [],
  mediate: [],
  rules: [
    { match: 'docs/**', triggers: [] },
    { match: 'src/**', triggers: ['code'] }
  ],
  steps: [
    {
      label: 'lint',
      run: 'npm run lint',
      when: ['code'],
      supersededBy: [],
      policeStderr: false,
      timeoutMs: 1000,
      holds: [],
      rerun: true
    },
    {
      label: 'unit',
      run: 'npm test',
      when: ['code'],
      supersededBy: [],
      policeStderr: false,
      timeoutMs: 1000,
      holds: [],
      rerun: true
    }
  ]
};

const FLAKY_CONFIG: ResolvedConfig = {
  ...CONFIG,
  flakes: { threshold: 3, snoozeLabel: 'flake-snoozed', playbookUrl: 'https://example.com/f.md' }
};

const IGNORED: Record<string, Response> = { 'git check-ignore -q .chreode/flakes.jsonl': '' };
const NOTE = 'git notes --ref=chreode-check add -f -m lint unit h';
const FLAKE_LOG = '/repo/.chreode/flakes.jsonl';

function scripted(over: Record<string, Response> = {}) {
  return fakeExec({
    'git status --porcelain': '',
    'git symbolic-ref -q --short HEAD': 'feature\n',
    'git rev-parse HEAD': 'h\n',
    'git rev-list --topo-order HEAD ^origin/main': '',
    'git merge-base HEAD origin/main': 'b\n',
    'git rev-parse --path-format=absolute --git-dir --git-common-dir': '/r/.git\n/r/.git\n',
    'git diff --name-only --no-renames -z b..h': 'src/x.ts\0',
    [NOTE]: '',
    'git notes --ref=chreode-check add -f -m lint h': '',
    'git notes --ref=chreode-check add -f -m no-op h': '',
    ...over
  });
}

function result(label: string, outcome: StepResult['outcome'] = 'passed'): StepResult {
  return { label, outcome, exitCode: 0, durationMs: 1, waitMs: 0, rerun: null };
}

interface Options {
  config?: ResolvedConfig;
  opts?: Partial<CheckOptions>;
  ctx?: RunContext;
  /** Results the fake runScheduledSteps resolves; default one pass per step. */
  results?: (steps: readonly PlannedStep[]) => StepResult[];
  throwFromRun?: Error;
}

async function harness(over: Record<string, Response> = {}, options: Options = {}) {
  const { exec, calls } = scripted(over);
  const logs: string[] = [];
  const errors: string[] = [];
  const session: FakeSession = fakeSession();
  const opened: { request: unknown; deps: unknown }[] = [];
  const unitsCalls: { steps: readonly PlannedStep[]; repo: string; cwd: string }[] = [];
  const runCalls: { steps: readonly PlannedStep[]; deps: ScheduledRunDeps }[] = [];
  const runnerOptions: unknown[] = [];
  const flakes: { event: FlakeEvent; path: string }[] = [];
  const units: UnitSpec[] = [];
  const marker = (() => {}) as unknown as ReturnType<CheckDeps['stepRunner']>;
  const telemetry = (() => []) as CheckDeps['readTelemetry'];

  const deps: Partial<CheckDeps> = {
    exec: exec as Exec,
    openSession: (request, sessionDeps) => {
      opened.push({ request, deps: sessionDeps });
      return Promise.resolve(session as Session);
    },
    unitsFor: (steps, repo, cwd) => {
      unitsCalls.push({ steps, repo, cwd });
      const made = steps.map((s) => ({
        key: { repo, label: s.label, variant: '' },
        cwd,
        command: s.command,
        holds: s.holds
      })) as UnitSpec[];
      units.push(...made);
      return made;
    },
    runScheduledSteps: (steps, runDeps) => {
      runCalls.push({ steps, deps: runDeps });
      if (options.throwFromRun) return Promise.reject(options.throwFromRun);
      const results = options.results ? options.results(steps) : steps.map((s) => result(s.label));
      return Promise.resolve(results);
    },
    stepRunner: (o) => {
      runnerOptions.push(o);
      return marker;
    },
    readTelemetry: telemetry,
    appendFlake: (event, path) => void flakes.push({ event, path }),
    repo: () => 'o/r',
    cwd: () => '/repo',
    now: () => 0,
    flakeLog: FLAKE_LOG,
    log: (m) => void logs.push(m),
    error: (m) => void errors.push(m)
  };

  const report: RunReport = await runCheck(
    async () => options.config ?? CONFIG,
    { full: false, allowStderr: false, base: null, skip: [], ...options.opts },
    deps,
    options.ctx
  );
  expect(calls.filter((c) => c.startsWith('gh'))).toEqual([]);
  return {
    report,
    calls,
    logs,
    errors,
    session,
    opened,
    unitsCalls,
    runCalls,
    runnerOptions,
    flakes,
    units,
    marker,
    telemetry,
    noted: calls.filter((c) => c.includes('notes') && c.includes(' add '))
  };
}

const NOTHING = { exitCode: 1, steps: [] };

describe('runCheck preconditions', () => {
  it('refuses a dirty tree', async () => {
    const h = await harness({ 'git status --porcelain': ' M x\n' });
    expect(h.report).toEqual(NOTHING);
    expect(h.errors).toEqual(['[chreode] working tree is dirty; commit or stash before checking']);
    expect(h.opened).toEqual([]);
  });

  it('refuses a detached HEAD', async () => {
    const h = await harness({ 'git symbolic-ref -q --short HEAD': new Error('detached') });
    expect(h.report).toEqual(NOTHING);
    expect(h.errors).toEqual(['[chreode] HEAD is detached; check out a branch before checking']);
    expect(h.opened).toEqual([]);
  });

  it('refuses flakes configured with .chreode/ not ignored', async () => {
    const h = await harness(
      { 'git check-ignore -q .chreode/flakes.jsonl': new Error('not ignored') },
      { config: FLAKY_CONFIG }
    );
    expect(h.report).toEqual(NOTHING);
    expect(h.errors).toEqual([
      '[chreode] `flakes` is configured but .chreode/ is not gitignored (the flake log would ' +
        'dirty the tree); add the line `.chreode/` to .gitignore'
    ]);
    const ok = await harness(IGNORED, { config: FLAKY_CONFIG });
    expect(ok.report.exitCode).toBe(0);
    const without = await harness();
    expect(without.calls).not.toContain('git check-ignore -q .chreode/flakes.jsonl');
  });

  it('may run on the base branch itself', async () => {
    const h = await harness({ 'git symbolic-ref -q --short HEAD': 'main\n' });
    expect(h.report.exitCode).toBe(0);
  });
});

describe('runCheck base', () => {
  const baseLine = (logs: string[]) => logs.find((l) => l.includes('base='));

  it('plans from the latest check note', async () => {
    const h = await harness({
      'git rev-list --topo-order HEAD ^origin/main': 'c1\n',
      'git notes --ref=chreode-check show c1': 'lint\n',
      'git diff --name-only --no-renames -z c1..h': 'src/x.ts\0'
    });
    expect(baseLine(h.logs)).toBe('[chreode] base=c1 head=h');
    expect(h.report.exitCode).toBe(0);
  });

  it('plans from a signoff note', async () => {
    const h = await harness({
      'git rev-list --topo-order HEAD ^origin/main': 'c1\n',
      'git notes --ref=chreode show c1': 'lint\n',
      'git diff --name-only --no-renames -z c1..h': 'src/x.ts\0'
    });
    expect(baseLine(h.logs)).toBe('[chreode] base=c1 head=h');
  });

  it('plans from the merge base when no note exists', async () => {
    const h = await harness();
    expect(baseLine(h.logs)).toBe('[chreode] base=b head=h');
  });

  it('plans from --base without walking the branch', async () => {
    const h = await harness(
      {
        'git rev-parse --verify v1^{commit}': 'b\n'
      },
      { opts: { base: 'v1' } }
    );
    expect(baseLine(h.logs)).toBe('[chreode] base=b head=h');
    expect(h.calls).not.toContain('git rev-list --topo-order HEAD ^origin/main');
  });

  it('cannot find the base without origin/main', async () => {
    const h = await harness({
      'git rev-list --topo-order HEAD ^origin/main': new Error('unknown revision')
    });
    expect(h.report).toEqual(NOTHING);
    expect(h.errors).toEqual(['[chreode] cannot find the base: unknown revision']);
  });

  it('has nothing to check when the base is HEAD', async () => {
    const h = await harness({ 'git merge-base HEAD origin/main': 'h\n' });
    expect(h.report).toEqual({ exitCode: 0, steps: [] });
    expect(h.logs).toEqual(['[chreode] nothing to check: h is HEAD']);
    expect(h.opened).toEqual([]);
    expect(h.noted).toEqual([]);
  });

  it('plans and runs every step with --full even when the base is HEAD', async () => {
    const h = await harness({ 'git merge-base HEAD origin/main': 'h\n' }, { opts: { full: true } });
    expect(h.report.exitCode).toBe(0);
    expect(h.runCalls[0]?.steps.map((s) => s.label)).toEqual(['lint', 'unit']);
  });
});

describe('runCheck run', () => {
  it('writes the note after a passing run', async () => {
    const h = await harness();
    expect(h.report).toEqual({ exitCode: 0, steps: [result('lint'), result('unit')] });
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]?.request).toEqual({ origin: 'check', units: h.units });
    const planSteps = h.runCalls[0]?.steps;
    expect(planSteps?.map((s) => s.label)).toEqual(['lint', 'unit']);
    expect(h.unitsCalls).toEqual([{ steps: planSteps, repo: 'o/r', cwd: '/repo' }]);
    const run = h.runCalls[0]!.deps;
    expect(run.sha).toBe('h');
    expect(run.appendFlake).toBeNull();
    expect(run.readTelemetry).toBe(h.telemetry);
    expect(run.runStep).toBe(h.marker);
    expect(run.session).toBe(h.session);
    expect(h.runnerOptions).toHaveLength(1);
    expect(h.runnerOptions[0]).toMatchObject({
      allowStderr: false,
      allowlist: CONFIG.stderrAllowlist,
      env: { CHREODE_HEAD: 'h', CHREODE_FLAKE_LOG: FLAKE_LOG }
    });
    expect(h.session.closed).toBe(true);
    expect(h.calls).toContain(NOTE);
    expect(h.logs).toContain('[chreode] check passed at h');
  });

  it('appends flake events to the flake log when flakes are configured', async () => {
    const h = await harness(IGNORED, { config: FLAKY_CONFIG });
    const event = { kind: 'load', file: 'lint' } as unknown as FlakeEvent;
    h.runCalls[0]!.deps.appendFlake!(event);
    expect(h.flakes).toEqual([{ event, path: FLAKE_LOG }]);
  });

  it('hands the context through', async () => {
    const signal = new AbortController().signal;
    const onWait = () => {};
    const heard: StepResult[] = [];
    const onStep = (r: StepResult) => void heard.push(r);
    const tested: (string | null)[] = [];
    const testing = (head: string | null) => void tested.push(head);
    const cancel = () => {};
    const h = await harness({}, { ctx: { signal, onWait, onStep, cancel, testing } });
    expect(tested).toEqual(['h', null]);
    const sessionDeps = h.opened[0]?.deps as Record<string, unknown>;
    expect(sessionDeps.onWait).toBe(onWait);
    expect(sessionDeps.signal).toBe(signal);
    h.runCalls[0]?.deps.onStep(result('lint'));
    expect(heard).toEqual([result('lint')]);

    const bare = await harness();
    const bareDeps = bare.opened[0]?.deps as Record<string, unknown>;
    expect('onWait' in bareDeps).toBe(false);
    expect('signal' in bareDeps).toBe(false);
    expect(bare.runCalls[0]?.deps.onStep).toBeTypeOf('function');
  });

  it('writes no note after a failing run', async () => {
    const results = [result('lint'), result('unit', 'failed')];
    const h = await harness({}, { results: () => results });
    expect(h.report).toEqual({ exitCode: 1, steps: results });
    expect(h.session.closed).toBe(true);
    expect(h.noted).toEqual([]);
  });

  it('fails on any failed step, and names them all at the end', async () => {
    const results = [result('lint', 'timed-out'), result('unit', 'failed'), result('e2e')];
    const h = await harness({}, { results: () => results });
    expect(h.report).toEqual({ exitCode: 1, steps: results });
    expect(h.noted).toEqual([]);
    expect(h.errors).toEqual(['\n[chreode] FAILED at: lint (timed out), unit (unexpected stderr)']);
  });

  it('fails when an acquire was interrupted', async () => {
    const h = await harness({}, { results: () => [result('lint', 'interrupted')] });
    expect(h.report.exitCode).toBe(1);
    expect(h.noted).toEqual([]);
  });

  it('withholds the note after --skip', async () => {
    const h = await harness({}, { opts: { skip: ['unit'] } });
    expect(h.report.exitCode).toBe(0);
    expect(h.runCalls[0]?.steps.map((s) => s.label)).toEqual(['lint']);
    expect(h.noted).toEqual([]);
    expect(h.logs).toContain('[chreode] check passed at h; no note written (--skip)');
  });

  it('rejects an unknown --skip label with the plan error', async () => {
    const h = await harness({}, { opts: { skip: ['nope'] } });
    expect(h.report).toEqual(NOTHING);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatch(/^\[chreode\] --skip names unknown step\(s\): nope/);
  });

  it('withholds the note after allowed stderr', async () => {
    const h = await harness(
      {},
      { results: () => [result('lint'), result('unit', 'allowed-stderr')] }
    );
    expect(h.report.exitCode).toBe(0);
    expect(h.noted).toEqual([]);
    expect(h.logs).toContain('[chreode] check passed at h; no note written (--allow-stderr)');
  });

  it('names both reasons when both withhold the note', async () => {
    const h = await harness(
      {},
      { opts: { skip: ['unit'] }, results: () => [result('lint', 'allowed-stderr')] }
    );
    expect(h.logs).toContain(
      '[chreode] check passed at h; no note written (--skip, --allow-stderr)'
    );
  });

  it('writes the note after a pass on rerun', async () => {
    const h = await harness(
      {},
      { results: () => [result('lint'), result('unit', 'passed-on-rerun')] }
    );
    expect(h.report.exitCode).toBe(0);
    expect(h.calls).toContain(NOTE);
  });

  it('skips a step that passed before, still names it in the note, and --base runs it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'chreode-check-')), 'passes.json');
    const over: Record<string, Response> = {
      'git rev-parse --path-format=absolute --git-path chreode/passes.json': `${file}\n`,
      'git merge-base --is-ancestor h h': '',
      'git rev-parse --verify b^{commit}': 'b\n'
    };
    const first = await harness(over);
    first.runCalls[0]!.deps.onStep(result('lint'));
    const second = await harness(over);
    expect(second.runCalls[0]?.steps.map((s) => s.label)).toEqual(['unit']);
    expect(second.logs).toContain(
      '[chreode] skipping lint (passed at h; nothing it reads has changed)'
    );
    expect(second.calls).toContain(NOTE);
    for (const opts of [{ base: 'b' }, { full: true }]) {
      first.runCalls[0]!.deps.onStep(result('lint'));
      const all = await harness(over, { opts });
      expect(all.runCalls[0]?.steps.map((s) => s.label)).toEqual(['lint', 'unit']);
    }
  });

  it('fails when HEAD moved during the run', async () => {
    const h = await harness({ 'git rev-parse HEAD': ['h\n', 'h2\n'] });
    expect(h.report.exitCode).toBe(1);
    expect(h.errors).toEqual([
      '[chreode] the steps changed the checkout (HEAD moved to h2); commit the change and re-run check.'
    ]);
    expect(h.noted).toEqual([]);
  });

  it('fails when the working tree was dirtied during the run', async () => {
    const h = await harness({ 'git status --porcelain': ['', ' M x\n'] });
    expect(h.report.exitCode).toBe(1);
    expect(h.errors).toEqual([
      '[chreode] the steps changed the checkout (the working tree is dirty); commit the change and re-run check.'
    ]);
    expect(h.noted).toEqual([]);
  });

  it('fails when the context was aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const h = await harness(
      {},
      {
        ctx: {
          signal: controller.signal,
          onWait: () => {},
          onStep: () => {},
          cancel: () => {},
          testing: () => {}
        }
      }
    );
    expect(h.report.exitCode).toBe(1);
    expect(h.noted).toEqual([]);
  });

  it('closes the session when the run throws', async () => {
    const boom = new Error('boom');
    const { exec, calls } = scripted();
    const session = fakeSession();
    await expect(
      runCheck(
        async () => CONFIG,
        { full: false, allowStderr: false, base: null, skip: [] },
        {
          exec,
          openSession: () => Promise.resolve(session),
          unitsFor: () => [],
          runScheduledSteps: () => Promise.reject(boom),
          stepRunner: () => (() => {}) as never,
          readTelemetry: () => [],
          repo: () => 'o/r',
          cwd: () => '/repo',
          now: () => 0,
          flakeLog: FLAKE_LOG,
          log: () => {},
          error: () => {}
        }
      )
    ).rejects.toBe(boom);
    expect(session.closed).toBe(true);
    expect(calls.filter((c) => c.includes(' add '))).toEqual([]);
  });
});

describe('runCheck with no steps', () => {
  it('opens no session for a plan of no steps and notes no-op', async () => {
    const h = await harness({ 'git diff --name-only --no-renames -z b..h': 'docs/x.md\0' });
    expect(h.report).toEqual({ exitCode: 0, steps: [] });
    expect(h.opened).toEqual([]);
    expect(h.runCalls).toEqual([]);
    expect(h.calls).toContain('git notes --ref=chreode-check add -f -m no-op h');
  });

  it('writes no note when --skip emptied the plan', async () => {
    const h = await harness({}, { opts: { skip: ['lint', 'unit'] } });
    expect(h.report).toEqual({ exitCode: 0, steps: [] });
    expect(h.opened).toEqual([]);
    expect(h.noted).toEqual([]);
  });
});

describe('checkCommand', () => {
  const load = () => Promise.reject(new Error('unused'));
  const jobCtx: RunContext = {
    signal: new AbortController().signal,
    onWait: () => {},
    onStep: () => {},
    cancel: () => {},
    testing: () => {}
  };

  function commandSetup(over: Partial<CheckCommandDeps> = {}, env: NodeJS.ProcessEnv = {}) {
    const rec = { out: '', err: '' };
    const ran: unknown[][] = [];
    const seen: Array<string | undefined> = [];
    const scripted = fakeExec({
      'git rev-parse --show-toplevel': '/repo\n',
      'git rev-parse HEAD': 'abc\n'
    });
    const deps: CheckCommandDeps = {
      jobs: memoryJobs(),
      watchToEnd: () => Promise.resolve(7),
      io: {
        stdout: {
          write: (s: string) => {
            rec.out += s;
            return true;
          }
        } as NodeJS.WritableStream,
        stderr: {
          write: (s: string) => {
            rec.err += s;
            return true;
          }
        } as NodeJS.WritableStream,
        stdinIsTerminal: false,
        onSigint: () => () => {}
      },
      exec: scripted.exec,
      env: { CHREODE_SCHEDULER_DIR: '/tmp/s', ...env },
      argv: [],
      cwd: () => '/repo',
      loadConfig: (flag) => {
        seen.push(flag);
        return load;
      },
      runCheck: (...args) => {
        ran.push(args);
        const report: RunReport = { exitCode: 4, steps: [] };
        return Promise.resolve(report);
      },
      ...over
    };
    return { deps, rec, ran, seen };
  }

  it('runs inline with --no-detach', async () => {
    const { deps, ran, seen } = commandSetup();
    const flags = {
      detach: false,
      full: true,
      base: 'v1',
      skip: ['unit'],
      allowStderr: true,
      config: 'c.ts'
    };
    expect(await checkCommand(flags, null, deps)).toBe(4);
    expect(ran[0]).toEqual([
      load,
      { full: true, allowStderr: true, base: 'v1', skip: ['unit'] },
      {},
      undefined
    ]);
    expect(seen).toEqual(['c.ts']);
  });

  it('defaults its options', async () => {
    const { deps, ran } = commandSetup();
    await checkCommand({ detach: false }, null, deps);
    expect(ran[0][1]).toEqual({ full: false, allowStderr: false, base: null, skip: [] });
  });

  it("ignores signoff's environment forms", async () => {
    const { deps, ran } = commandSetup({}, { CHREODE_FULL: '1' });
    await checkCommand({ detach: false }, null, deps);
    expect(ran[0][1]).toMatchObject({ full: false });
  });

  it('reports to its context', async () => {
    const { deps, ran } = commandSetup();
    expect(await checkCommand({}, jobCtx, deps)).toBe(4);
    expect(ran[0][3]).toBe(jobCtx);
    expect(deps.jobs.listJobs()).toEqual([]);
  });

  it('prints the report as the last stdout line with --json', async () => {
    const { deps, rec } = commandSetup();
    await checkCommand({ detach: false, json: true }, null, deps);
    expect(rec.out).toBe(JSON.stringify({ exitCode: 4, steps: [] }) + '\n');
  });

  it('prints no report to a context', async () => {
    const { deps, rec } = commandSetup();
    await checkCommand({ detach: false, json: true }, jobCtx, deps);
    expect(rec.out).toBe('');
  });

  it('submits a check job', async () => {
    const { deps, ran } = commandSetup();
    expect(await checkCommand({}, null, deps)).toBe(7);
    expect(deps.jobs.listJobs()[0].kind).toBe('check');
    expect(ran).toEqual([]);
  });

  it('runs inline when the submission fails', async () => {
    const { deps, ran } = commandSetup({
      jobs: memoryJobs({ failSubmit: new Error('disk full') })
    });
    expect(await checkCommand({}, null, deps)).toBe(4);
    expect(ran).toHaveLength(1);
  });
});
