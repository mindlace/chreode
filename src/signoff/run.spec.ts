import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeExec, type Response } from '../../test/support/fake-exec.js';
import { resolveTiming, type ResolvedConfig } from '../config/types.js';
import type { FlakeIssue, FlakeLedgerDeps } from '../flakes/ledger.js';
import { appendFlakeEvent, readFlakeEvents, type FlakeEvent } from '../flakes/log.js';
import {
  SchedulerCancelled,
  type RequestSpec,
  type RunContext,
  type StepAttempt,
  type StepResult
} from '../scheduler/contract/index.js';
import {
  fakeSession,
  type FakeSession,
  type FakeSessionOptions
} from '../scheduler/contract/fakes.js';
import { runSignoff, runSignoffReport, type SignoffDeps, type SignoffOptions } from './run.js';
import type { TailEffects } from './tail.js';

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
    { match: 'src/**', triggers: ['lint'] }
  ],
  steps: [
    {
      label: 'lint',
      run: 'npm run lint',
      when: ['lint'],
      supersededBy: [],
      after: [],
      policeStderr: false,
      timeoutMs: 1000,
      holds: [],
      rerun: true
    }
  ]
};

const OPTS: SignoffOptions = {
  full: false,
  dryRun: false,
  noMerge: true,
  noPush: false,
  allowStderr: false,
  base: null,
  skip: []
};

const load = (config: ResolvedConfig) => async () => config;

const MERGED: Record<string, Response> = {
  'git fetch origin main': '',
  'git rev-list HEAD..origin/main': 'abc\n',
  'git merge --no-edit origin/main': ''
};

function scripted(over: Record<string, Response> = {}) {
  return fakeExec({
    'git status --porcelain': '',
    'git symbolic-ref -q --short HEAD': 'feature\n',
    'git rev-list HEAD..@{u}': new Error('no upstream'),
    'gh auth status': '',
    'git config user.email': 'me@example.com\n',
    'git rev-parse HEAD': 'h\n',
    'git rev-list --topo-order HEAD ^origin/main': '',
    'git merge-base HEAD origin/main': 'b\n',
    'git rev-parse --verify b^{commit}': 'b\n',
    'git rev-parse --verify h^{commit}': 'h\n',
    'git rev-parse --path-format=absolute --git-dir --git-common-dir': '/r/.git\n/r/.git\n',
    'git diff --name-only --no-renames -z b..h': 'src/x.ts\0',
    ...over
  });
}

function harness(
  over: Record<string, Response> = {},
  attempts: readonly Partial<StepAttempt>[] = [],
  sessionOpts: FakeSessionOptions = {}
) {
  const events: string[] = [];
  const errors: string[] = [];
  const { exec, calls } = scripted(over);
  const sessions: FakeSession[] = [];
  const requests: Pick<RequestSpec, 'origin' | 'units'>[] = [];
  /** Every acquire, granted or rejected, takes 30 ms of this clock. */
  const clock = { t: 0 };
  const shells: {
    command: string;
    env: NodeJS.ProcessEnv;
    signals: unknown;
    ownGroup: boolean | undefined;
  }[] = [];
  let ran = 0;
  const tail: TailEffects = {
    push: () => void events.push('push'),
    postStatus: (sha, d) => void events.push(`status ${sha} ${d}`),
    writeNote: (sha, labels) => void events.push(`note ${sha} ${JSON.stringify(labels)}`),
    prUrl: () => null
  };
  const deps: Partial<SignoffDeps> = {
    exec,
    runShell: async (command, env, onSpawn, signals, ownGroup) => {
      shells.push({ command, env, signals, ownGroup });
      onSpawn(77);
      clock.t += 40;
    },
    tail,
    openSession: async (request) => {
      const session = fakeSession(sessionOpts);
      const acquire = session.acquire.bind(session);
      session.acquire = async (...args) => {
        clock.t += 30;
        return acquire(...args);
      };
      const close = session.close.bind(session);
      session.close = async () => {
        events.push('close');
        await close();
      };
      sessions.push(session);
      requests.push(request);
      events.push('open');
      return session;
    },
    runStep: async (s) => {
      events.push(`run ${s.label}`);
      return { outcome: 'passed', exitCode: 0, durationMs: 5, ...attempts[ran++] };
    },
    readTelemetry: () => [],
    repo: () => 'o/r',
    cwd: () => '/r',
    now: () => clock.t,
    log: () => {},
    warn: () => {},
    error: (m) => void errors.push(m)
  };
  return { events, errors, calls, deps, sessions, requests, clock, shells };
}
/** Sessions that got no scheduler. */
const ONE_AT_A_TIME: FakeSessionOptions = { mode: 'serial-fallback' };
const FAILS = [{ outcome: 'failed', exitCode: 1 }] as const;

const FLAKY_CONFIG: ResolvedConfig = {
  ...CONFIG,
  flakes: { threshold: 3, snoozeLabel: 'flake-snoozed', playbookUrl: 'https://example.com/f.md' }
};
const IGNORED: Record<string, Response> = { 'git check-ignore -q .chreode/flakes.jsonl': '' };
const EVENT: FlakeEvent = {
  kind: 'unit',
  runner: 'vitest',
  project: '',
  file: 'src/x.spec.ts',
  title: 'x',
  firstAttemptError: 'boom',
  at: '2026-10-11T00:00:00.000Z'
};
const TITLE = 'flake(unit): src/x.spec.ts › x';

function fakeLedger(
  events: string[],
  opts: { open?: FlakeIssue[]; prior?: number; fail?: boolean }
): FlakeLedgerDeps {
  return {
    listOpenFlakeIssues: () => {
      if (opts.fail) throw new Error('HTTP 502');
      return opts.open ?? [];
    },
    countOccurrenceComments: () => opts.prior ?? 0,
    createIssue: (title) => {
      events.push(`file ${title}`);
      return { number: 7, title, url: 'https://gh/i/7', labels: ['flake'] };
    },
    commentIssue: (n) => void events.push(`comment ${n}`)
  };
}

/** A harness whose step records one flake before it passes (or fails). */
function flaky(
  ledger: { open?: FlakeIssue[]; prior?: number; fail?: boolean } = {},
  attempts: readonly Partial<StepAttempt>[] = []
) {
  const h = harness(IGNORED, attempts);
  const flakeLog = join(mkdtempSync(join(tmpdir(), 'chreode-run-')), 'flakes.jsonl');
  const runStep = h.deps.runStep!;
  h.deps.runStep = async (s, env, onSpawn, o) => {
    appendFlakeEvent(EVENT, flakeLog);
    return runStep(s, env, onSpawn, o);
  };
  h.deps.flakeLog = flakeLog;
  h.deps.ledger = fakeLedger(h.events, ledger);
  return { ...h, flakeLog };
}

describe('runSignoff', () => {
  describe('flakes', () => {
    it('files a flake seen by a passing run, clears the log, and signs off', async () => {
      const h = flaky();
      expect(await runSignoff(load(FLAKY_CONFIG), OPTS, h.deps)).toBe(0);
      expect(h.events).toEqual([
        'open',
        'run lint',
        'close',
        `file ${TITLE}`,
        'push',
        'status h signed off by me@example.com',
        'note h ["lint"]'
      ]);
      expect(existsSync(h.flakeLog)).toBe(false);
    });

    it('still reports a flake when a step fails', async () => {
      const h = flaky({}, FAILS);
      expect(await runSignoff(load(FLAKY_CONFIG), OPTS, h.deps)).toBe(1);
      expect(h.events).toEqual(['open', 'run lint', 'close', `file ${TITLE}`]);
    });

    it('fails an otherwise passing run on escalation, names the issue, posts nothing', async () => {
      const open = [{ number: 42, title: TITLE, url: 'https://gh/i/42', labels: ['flake'] }];
      const h = flaky({ open, prior: 1 });
      expect(await runSignoff(load(FLAKY_CONFIG), OPTS, h.deps)).toBe(1);
      expect(h.events).toEqual(['open', 'run lint', 'close', 'comment 42']);
      expect(h.errors.join('\n')).toContain('https://gh/i/42');
    });

    it('a GitHub failure warns, keeps the log, and still signs off', async () => {
      const h = flaky({ fail: true });
      const warnings: string[] = [];
      h.deps.warn = (m) => void warnings.push(m);
      expect(await runSignoff(load(FLAKY_CONFIG), OPTS, h.deps)).toBe(0);
      expect(readFlakeEvents(h.flakeLog)).toHaveLength(1);
      expect(warnings).not.toHaveLength(0);
      expect(h.events).toContain('push');
    });

    it('without a flakes block, leaves the log alone', async () => {
      const h = flaky();
      expect(await runSignoff(load(CONFIG), OPTS, h.deps)).toBe(0);
      expect(readFlakeEvents(h.flakeLog)).toHaveLength(1);
      expect(h.events.some((e) => e.startsWith('file'))).toBe(false);
    });

    it('a dry run never reaches the ledger', async () => {
      const h = flaky();
      appendFlakeEvent(EVENT, h.flakeLog);
      expect(await runSignoff(load(FLAKY_CONFIG), { ...OPTS, dryRun: true }, h.deps)).toBe(0);
      expect(h.events).toEqual([]);
      expect(readFlakeEvents(h.flakeLog)).toHaveLength(1);
    });

    it('refuses to start when .chreode/ is not gitignored', async () => {
      const h = harness({ 'git check-ignore -q .chreode/flakes.jsonl': new Error('exit 1') });
      expect(await runSignoff(load(FLAKY_CONFIG), OPTS, h.deps)).toBe(1);
      expect(h.errors.join('\n')).toContain('.gitignore');
      expect(h.events).toEqual([]);
    });
  });

  it('runs the plan in a session, then pushes, posts and notes', async () => {
    const h = harness();
    expect(await runSignoff(load(CONFIG), OPTS, h.deps)).toBe(0);
    expect(h.events).toEqual([
      'open',
      'run lint',
      'close',
      'push',
      'status h signed off by me@example.com',
      'note h ["lint"]'
    ]);
  });

  it('an empty plan opens no session and still signs off as a no-op', async () => {
    const h = harness({ 'git diff --name-only --no-renames -z b..h': 'docs/a.md\0' });
    expect(await runSignoff(load(CONFIG), OPTS, h.deps)).toBe(0);
    expect(h.events).toEqual(['push', 'status h signed off by me@example.com', 'note h []']);
  });

  it('a version-only package.json bump runs only versionBumpTriggers, and says so', async () => {
    const pkg = (version: string) => JSON.stringify({ name: 'w', version });
    const h = harness({
      'git diff --name-only --no-renames -z b..h': 'package.json\0',
      'git show b:package.json': pkg('1.0.0'),
      'git show h:package.json': pkg('1.1.0')
    });
    const logs: string[] = [];
    const bump = { ...CONFIG, versionBumpTriggers: ['lint'] };
    expect(await runSignoff(load(bump), OPTS, { ...h.deps, log: (m) => void logs.push(m) })).toBe(
      0
    );
    expect(h.events).toContain('run lint');
    expect(logs).toContain('[chreode] version-only: package.json');
    expect(logs.join('\n')).not.toContain('matched no rule');
  });

  it('--full does not inspect package.json versions', async () => {
    const h = harness({ 'git diff --name-only --no-renames -z b..h': 'package.json\0' });
    expect(await runSignoff(load(CONFIG), { ...OPTS, full: true, dryRun: true }, h.deps)).toBe(0);
    expect(h.calls.some((c) => c.startsWith('git show'))).toBe(false);
  });

  describe('steps that already passed', () => {
    const TWO: ResolvedConfig = {
      ...CONFIG,
      steps: [CONFIG.steps[0]!, { ...CONFIG.steps[0]!, label: 'unit', run: 'npm test' }]
    };
    const remembering = (): Record<string, Response> => ({
      ...IGNORED,
      'git rev-parse --path-format=absolute --git-path chreode/passes.json': join(
        mkdtempSync(join(tmpdir(), 'chreode-run-')),
        'passes.json'
      ),
      'git merge-base --is-ancestor h h': ''
    });
    /** Each harness has its own clock; a pass must not come from the next one's future. */
    const at0 = (h: { deps: Partial<SignoffDeps> }) => ({ ...h.deps, now: () => 0 });
    const ranIn = (h: { events: string[] }) => h.events.filter((e) => e.startsWith('run '));

    it('after a failure only the failed step runs, and the note names both', async () => {
      const over = remembering();
      const first = harness(over, [{}, FAILS[0]]);
      expect(await runSignoff(load(TWO), OPTS, at0(first))).toBe(1);
      const second = harness(over);
      expect(await runSignoff(load(TWO), OPTS, at0(second))).toBe(0);
      expect(second.events).toEqual([
        'open',
        'run unit',
        'close',
        'push',
        'status h signed off by me@example.com',
        'note h ["lint","unit"]'
      ]);
    });

    it('a step that passed after the failure is not run again', async () => {
      const over = remembering();
      const first = harness(over, [FAILS[0]]);
      expect(await runSignoff(load(TWO), OPTS, at0(first))).toBe(1);
      expect(ranIn(first)).toEqual(['run lint', 'run unit']);
      const second = harness(over);
      expect(await runSignoff(load(TWO), OPTS, at0(second))).toBe(0);
      expect(ranIn(second)).toEqual(['run lint']);
    });

    it('--full and --base run every step', async () => {
      const over = remembering();
      for (const opts of [OPTS, { ...OPTS, full: true }, { ...OPTS, base: 'b' }]) {
        const h = harness(over);
        expect(await runSignoff(load(TWO), opts, at0(h))).toBe(0);
        expect(ranIn(h)).toEqual(['run lint', 'run unit']);
      }
    });

    it('a flake that escalated makes the next signoff run the steps again', async () => {
      const over = remembering();
      const first = harness(over);
      const flakeLog = join(mkdtempSync(join(tmpdir(), 'chreode-run-')), 'flakes.jsonl');
      appendFlakeEvent(EVENT, flakeLog);
      const open = [{ number: 42, title: TITLE, url: 'https://gh/i/42', labels: ['flake'] }];
      const ledger = fakeLedger(first.events, { open, prior: 1 });
      const config = { ...TWO, flakes: FLAKY_CONFIG.flakes };
      expect(await runSignoff(load(config), OPTS, { ...at0(first), flakeLog, ledger })).toBe(1);
      expect(ranIn(first)).toEqual(['run lint', 'run unit']);
      const second = harness(over);
      expect(await runSignoff(load(config), OPTS, { ...at0(second), flakeLog, ledger })).toBe(0);
      expect(ranIn(second)).toEqual(['run lint', 'run unit']);
    });
  });

  it('a failing step exits 1, closes the session, and posts nothing', async () => {
    const h = harness({}, FAILS);
    expect(await runSignoff(load(CONFIG), OPTS, h.deps)).toBe(1);
    expect(h.events).toEqual(['open', 'run lint', 'close']);
  });

  it('--dry-run plans and stops: no session, no tail', async () => {
    const h = harness();
    expect(await runSignoff(load(CONFIG), { ...OPTS, dryRun: true }, h.deps)).toBe(0);
    expect(h.events).toEqual([]);
  });

  it('refuses to post when the steps dirtied the tree', async () => {
    const h = harness({ 'git status --porcelain': ['', ' M package-lock.json\n'] });
    expect(await runSignoff(load(CONFIG), OPTS, h.deps)).toBe(1);
    expect(h.events).toEqual(['open', 'run lint', 'close']);
    expect(h.errors.join('\n')).toContain('Nothing was posted');
  });

  it('a failed precondition exits 1 before merging', async () => {
    const h = harness({ 'git status --porcelain': ' M x\n' });
    expect(await runSignoff(load(CONFIG), { ...OPTS, noMerge: false }, h.deps)).toBe(1);
    expect(h.calls.some((c) => c.startsWith('git fetch'))).toBe(false);
  });

  it('a merge conflict exits 1 and runs nothing', async () => {
    const h = harness({
      'git fetch origin main': '',
      'git rev-list HEAD..origin/main': 'abc\n',
      'git merge --no-edit origin/main': new Error('CONFLICT'),
      'git rev-parse -q --verify MERGE_HEAD': 'abc\n'
    });
    expect(await runSignoff(load(CONFIG), { ...OPTS, noMerge: false }, h.deps)).toBe(1);
    expect(h.events).toEqual([]);
    expect(h.errors.join('\n')).toContain('conflict');
  });

  it('nothing between base and HEAD exits 0 without running or posting', async () => {
    const h = harness();
    expect(await runSignoff(load(CONFIG), { ...OPTS, base: 'h' }, h.deps)).toBe(0);
    expect(h.events).toEqual([]);
  });

  it('an unknown --skip label exits 1', async () => {
    const h = harness();
    expect(await runSignoff(load(CONFIG), { ...OPTS, skip: ['lnt'] }, h.deps)).toBe(1);
    expect(h.events).toEqual([]);
  });

  it('refuses to post when HEAD moved during the steps', async () => {
    const h = harness({ 'git rev-parse HEAD': ['h\n', 'other\n'] });
    expect(await runSignoff(load(CONFIG), OPTS, h.deps)).toBe(1);
    expect(h.events).toEqual(['open', 'run lint', 'close']);
    expect(h.errors.join('\n')).toContain('Nothing was posted');
  });

  it('refuses to run when afterMerge dirtied the tree', async () => {
    const h = harness({
      'git fetch origin main': '',
      'git rev-list HEAD..origin/main': 'abc\n',
      'git merge --no-edit origin/main': '',
      'git status --porcelain': ['', ' M package-lock.json\n']
    });
    const config = { ...CONFIG, afterMerge: 'npm install' };
    expect(await runSignoff(load(config), { ...OPTS, noMerge: false }, h.deps)).toBe(1);
    expect(h.events).toEqual(['open', 'close']);
    expect(h.errors.join('\n')).toContain('afterMerge');
  });

  describe('afterMerge', () => {
    const AFTER = { ...CONFIG, afterMerge: 'npm install' };
    const MERGING = { ...OPTS, noMerge: false };
    const GRANT_ENV = { CHREODE_GRANT: 'g', CHREODE_TELEMETRY: '/t/1' };
    const PLAN_DIFF = 'git diff --name-only --no-renames -z b..h';

    it('runs in its own session, before the plan is made', async () => {
      const h = harness(MERGED, [], { env: GRANT_ENV });
      let callsAtFirstClose = -1;
      const open = h.deps.openSession!;
      h.deps.openSession = async (request) => {
        const session = await open(request);
        const close = session.close.bind(session);
        session.close = async () => {
          if (callsAtFirstClose < 0) callsAtFirstClose = h.calls.length;
          await close();
        };
        return session;
      };
      expect(await runSignoff(load(AFTER), MERGING, h.deps)).toBe(0);
      expect(h.requests[0]).toEqual({
        origin: 'signoff',
        units: [
          {
            key: { repo: 'o/r', label: 'afterMerge', variant: '' },
            cwd: '/r',
            command: 'npm install',
            holds: []
          }
        ]
      });
      expect(h.shells).toHaveLength(1);
      expect(h.shells[0]!.command).toBe('npm install');
      expect(h.shells[0]!.env).toMatchObject({ ...GRANT_ENV, CHREODE_SIGNOFF: '1' });
      expect(h.sessions[0]!.started).toEqual([{ grantId: 'g1', rootPid: 77, pgid: 77 }]);
      // 40 ms in runShell; the 30 ms spent waiting for the grant is not in it
      expect(h.sessions[0]!.released).toEqual([
        { grantId: 'g1', outcome: { state: 'passed', exitCode: 0, durationMs: 40 } }
      ]);
      expect(h.events.slice(0, 5)).toEqual(['open', 'close', 'open', 'run lint', 'close']);
      expect(h.calls.slice(0, callsAtFirstClose)).not.toContain(PLAN_DIFF);
      expect(h.calls).toContain(PLAN_DIFF);
    });

    it('a failing afterMerge is released as failed, and signoff stops', async () => {
      const h = harness(MERGED);
      h.deps.runShell = async () => {
        h.clock.t += 40;
        throw new Error('exit 1');
      };
      expect(await runSignoffReport(load(AFTER), MERGING, h.deps)).toEqual({
        exitCode: 1,
        steps: []
      });
      expect(h.sessions).toHaveLength(1);
      expect(h.sessions[0]!.released).toEqual([
        { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 40 } }
      ]);
      expect(h.events).toEqual(['open', 'close']);
      expect(h.errors).toContain('[chreode] afterMerge failed');
    });

    it('a rejected acquire runs nothing, closes the session and exits 1', async () => {
      const h = harness(MERGED, [], {
        rejectAcquire: { at: 0, error: new SchedulerCancelled('cancelled') }
      });
      expect(await runSignoffReport(load(AFTER), MERGING, h.deps)).toEqual({
        exitCode: 1,
        steps: []
      });
      expect(h.shells).toEqual([]);
      expect(h.errors).toEqual(['[chreode] cancelled']);
      expect(h.sessions[0]!.closed).toBe(true);
      expect(h.sessions[0]!.released).toEqual([]);
      expect(h.events).toEqual(['open', 'close']);
    });

    it("in an inherited session stays in signoff's group, and started gets a null group", async () => {
      const h = harness(MERGED, [], { mode: 'inherited' });
      expect(await runSignoff(load(AFTER), MERGING, h.deps)).toBe(0);
      expect(h.shells.map((s) => [s.signals, s.ownGroup])).toEqual([[undefined, false]]);
      expect(h.sessions[0]!.started).toEqual([{ grantId: 'g1', rootPid: 77, pgid: null }]);
    });

    it('in a scheduled session has its own group, and started gets the pid as the group', async () => {
      const h = harness(MERGED, [], { mode: 'scheduled' });
      expect(await runSignoff(load(AFTER), MERGING, h.deps)).toBe(0);
      expect(h.shells.map((s) => [s.signals, s.ownGroup])).toEqual([[undefined, true]]);
      expect(h.sessions[0]!.started).toEqual([{ grantId: 'g1', rootPid: 77, pgid: 77 }]);
    });

    it('with nothing merged, opens no session for it', async () => {
      const h = harness();
      expect(await runSignoff(load(AFTER), OPTS, h.deps)).toBe(0);
      expect(h.shells).toEqual([]);
      expect(h.requests.map((r) => r.units[0]!.key.label)).toEqual(['lint']);
    });
  });

  describe('a partial run posts but writes no note', () => {
    it('--skip', async () => {
      const h = harness();
      expect(await runSignoff(load(CONFIG), { ...OPTS, skip: ['lint'] }, h.deps)).toBe(0);
      expect(h.events).toEqual(['push', 'status h signed off by me@example.com (skipped: lint)']);
    });

    it('--base', async () => {
      const h = harness();
      expect(await runSignoff(load(CONFIG), { ...OPTS, base: 'b' }, h.deps)).toBe(0);
      expect(h.events).toEqual([
        'open',
        'run lint',
        'close',
        'push',
        'status h signed off by me@example.com (base=b)'
      ]);
    });

    it('--allow-stderr that let a step pass', async () => {
      const h = harness({}, [{ outcome: 'allowed-stderr' }]);
      expect(await runSignoff(load(CONFIG), { ...OPTS, allowStderr: true }, h.deps)).toBe(0);
      expect(h.events).toEqual([
        'open',
        'run lint',
        'close',
        'push',
        'status h signed off by me@example.com (allowed stderr: lint)'
      ]);
    });
  });

  describe('after a merge', () => {
    const MERGED_CONFIG: ResolvedConfig = {
      ...CONFIG,
      rules: [{ match: 'src/**', triggers: ['unit'] }],
      steps: [{ ...CONFIG.steps[0]!, label: 'unit', run: 'npm test', when: ['unit'] }]
    };

    it('plans with the config the merge brought in', async () => {
      const h = harness(MERGED);
      const loads: ResolvedConfig[] = [CONFIG, MERGED_CONFIG];
      const loader = async () => loads.shift()!;
      expect(await runSignoff(loader, { ...OPTS, noMerge: false }, h.deps)).toBe(0);
      expect(loads).toEqual([]);
      expect(h.events).toContain('run unit');
      expect(h.events).not.toContain('run lint');
    });

    it('does not reload when nothing was merged', async () => {
      const h = harness();
      let n = 0;
      const loader = async () => {
        n += 1;
        return CONFIG;
      };
      expect(await runSignoff(loader, OPTS, h.deps)).toBe(0);
      expect(n).toBe(1);
    });

    it('a merged config that fails to load exits 1 and runs nothing', async () => {
      const h = harness(MERGED);
      const loads: Array<() => ResolvedConfig> = [
        () => CONFIG,
        () => {
          throw new Error('steps[0].label must be a string');
        }
      ];
      const loader = async () => loads.shift()!();
      expect(await runSignoff(loader, { ...OPTS, noMerge: false }, h.deps)).toBe(1);
      expect(h.events).toEqual([]);
      expect(h.errors.join('\n')).toContain('steps[0].label must be a string');
    });
  });
});

describe('runSignoffReport', () => {
  const ctxOf = (signal: AbortSignal) => {
    const steps: StepResult[] = [];
    const tested: (string | null)[] = [];
    const ctx: RunContext = {
      signal,
      onWait: () => {},
      onStep: (r) => void steps.push(r),
      cancel: () => {},
      testing: (head) => void tested.push(head)
    };
    return { ctx, steps, tested };
  };
  const TWO: ResolvedConfig = {
    ...CONFIG,
    rules: [{ match: 'src/**', triggers: ['lint', 'unit'] }],
    steps: [
      CONFIG.steps[0]!,
      { ...CONFIG.steps[0]!, label: 'unit', run: 'npm test', when: ['unit'] }
    ]
  };

  it('returns the exit code with the step results, from one session of origin signoff', async () => {
    const h = harness();
    expect(await runSignoffReport(load(CONFIG), OPTS, h.deps)).toEqual({
      exitCode: 0,
      steps: [
        { label: 'lint', outcome: 'passed', exitCode: 0, durationMs: 5, waitMs: 30, rerun: null }
      ]
    });
    expect(h.requests).toEqual([
      {
        origin: 'signoff',
        units: [
          {
            key: { repo: 'o/r', label: 'lint', variant: '' },
            cwd: '/r',
            command: 'npm run lint',
            holds: []
          }
        ]
      }
    ]);
  });

  it('an empty plan opens no session and reports no steps', async () => {
    const h = harness({ 'git diff --name-only --no-renames -z b..h': 'docs/a.md\0' });
    expect(await runSignoffReport(load(CONFIG), OPTS, h.deps)).toEqual({ exitCode: 0, steps: [] });
    expect(h.sessions).toEqual([]);
  });

  it.each([
    ['a failed precondition', { 'git status --porcelain': ' M x\n' }, OPTS, 1],
    ['a dry run', {}, { ...OPTS, dryRun: true }, 0],
    ['nothing to sign off', {}, { ...OPTS, base: 'h' }, 0]
  ] as const)(
    'stopping before the steps (%s) reports an empty step list',
    async (_n, over, opts, exitCode) => {
      const h = harness({ ...over });
      expect(await runSignoffReport(load(CONFIG), { ...opts }, h.deps)).toEqual({
        exitCode,
        steps: []
      });
    }
  );

  it('a failed step exits 1, reports its result, and posts nothing', async () => {
    const h = harness({}, FAILS);
    const report = await runSignoffReport(load(CONFIG), OPTS, h.deps);
    expect(report.exitCode).toBe(1);
    expect(report.steps.map((s) => s.outcome)).toEqual(['failed']);
    expect(h.events).toEqual(['open', 'run lint', 'close']);
  });

  it('names every failure at the end, and posts nothing though the last step passed', async () => {
    const h = harness({}, [FAILS[0], { outcome: 'failed', exitCode: 2 }, {}], ONE_AT_A_TIME);
    const three = {
      ...TWO,
      steps: [...TWO.steps, { ...TWO.steps[1]!, label: 'e2e', run: 'npm run e2e' }]
    };
    const report = await runSignoffReport(load(three), OPTS, h.deps);
    expect(report.exitCode).toBe(1);
    expect(report.steps.map((s) => s.outcome)).toEqual(['failed', 'failed', 'passed']);
    expect(h.events).toEqual(
      ['lint', 'unit', 'e2e'].flatMap((label) => ['open', `run ${label}`, 'close'])
    );
    expect(h.errors).toEqual(['\n[chreode] FAILED at: lint (exit 1), unit (exit 2)']);
  });

  it('a runStep that throws closes the session, exits 1 with one error line', async () => {
    const h = harness({}, [], ONE_AT_A_TIME);
    const passing = h.deps.runStep!;
    h.deps.runStep = async (s, env, onSpawn, o) => {
      if (s.label === 'unit') throw new Error('boom');
      return passing(s, env, onSpawn, o);
    };
    expect(await runSignoffReport(load(TWO), OPTS, h.deps)).toEqual({
      exitCode: 1,
      steps: [
        { label: 'lint', outcome: 'passed', exitCode: 0, durationMs: 5, waitMs: 30, rerun: null }
      ]
    });
    expect(h.errors).toEqual(['[chreode] boom']);
    expect(h.sessions.flatMap((x) => x.released.map((y) => y.outcome.state))).toEqual([
      'passed',
      'failed'
    ]);
    expect(h.events).toEqual(['open', 'run lint', 'close', 'open', 'close']);
  });

  it('opens one session per step, which print no waits', async () => {
    const h = harness();
    const overs: unknown[] = [];
    const open = h.deps.openSession!;
    h.deps.openSession = (request, over) => {
      overs.push(over);
      return open(request);
    };
    const report = await runSignoffReport(load(TWO), OPTS, h.deps);
    expect(report.steps.map((s) => s.label)).toEqual(['lint', 'unit']);
    expect(h.requests.map((r) => r.units.map((u) => u.key.label))).toEqual([['lint'], ['unit']]);
    expect(overs).toEqual(
      [1, 2].map(() => ({
        onWait: expect.any(Function),
        quietWaits: true,
        maxWaitMs: 4 * 60 * 60_000
      }))
    );
    expect(h.sessions.every((s) => s.closed)).toBe(true);
  });

  it('a rerun that ends allowed-stderr reaches the tail as waived', async () => {
    const h = harness({}, [...FAILS, { outcome: 'allowed-stderr' }], { coRan: [true] });
    const report = await runSignoffReport(load(CONFIG), { ...OPTS, allowStderr: true }, h.deps);
    expect(report.exitCode).toBe(0);
    expect(report.steps[0]).toMatchObject({ outcome: 'allowed-stderr', rerun: { passed: true } });
    expect(h.events).toEqual([
      'open',
      'run lint',
      'close',
      'open',
      'run lint',
      'close',
      'push',
      'status h signed off by me@example.com (allowed stderr: lint)'
    ]);
  });

  it('a pass on rerun signs off, and with a flakes block its flake is filed', async () => {
    const h = harness(IGNORED, [...FAILS, {}], { coRan: [true] });
    h.deps.flakeLog = join(mkdtempSync(join(tmpdir(), 'chreode-run-')), 'flakes.jsonl');
    h.deps.ledger = fakeLedger(h.events, {});
    const report = await runSignoffReport(load(FLAKY_CONFIG), OPTS, h.deps);
    expect(report.exitCode).toBe(0);
    expect(report.steps[0]!.outcome).toBe('passed-on-rerun');
    expect(h.events).toEqual([
      'open',
      'run lint',
      'close',
      'open',
      'run lint',
      'close',
      'file flake(load): lint › failed under load, passed alone',
      'push',
      'status h signed off by me@example.com',
      'note h ["lint"]'
    ]);
  });

  it('without a flakes block a pass on rerun writes no flake log', async () => {
    const h = harness({}, [...FAILS, {}], { coRan: [true] });
    h.deps.flakeLog = join(mkdtempSync(join(tmpdir(), 'chreode-run-')), 'flakes.jsonl');
    expect((await runSignoffReport(load(CONFIG), OPTS, h.deps)).exitCode).toBe(0);
    expect(existsSync(h.deps.flakeLog)).toBe(false);
  });

  it('the context hears each step', async () => {
    const h = harness();
    const c = ctxOf(new AbortController().signal);
    const report = await runSignoffReport(load(CONFIG), OPTS, h.deps, c.ctx);
    expect(c.steps).toEqual(report.steps);
    expect(report.exitCode).toBe(0);
  });

  it('names the commit under test after the merge, and none by the push', async () => {
    const h = harness(MERGED);
    const c = ctxOf(new AbortController().signal);
    const merging = { ...OPTS, noMerge: false };
    let mergedFirst = false;
    let atPush: unknown;
    const { testing } = c.ctx;
    c.ctx.testing = (head) => {
      mergedFirst ||= c.tested.length === 0 && h.calls.includes('git merge --no-edit origin/main');
      testing(head);
    };
    h.deps.tail!.push = () => void (atPush = [...c.tested]);
    await runSignoffReport(load({ ...CONFIG, afterMerge: 'npm ci' }), merging, h.deps, c.ctx);
    expect(mergedFirst).toBe(true);
    expect(atPush).toEqual(['h', 'h', null]);
  });

  it('an aborted context reports the steps, exits 1, and runs no tail', async () => {
    const h = harness();
    const c = ctxOf(AbortSignal.abort());
    const report = await runSignoffReport(load(CONFIG), OPTS, h.deps, c.ctx);
    expect(report.exitCode).toBe(1);
    expect(report.steps).toHaveLength(1);
    expect(h.events).toEqual(['open', 'run lint', 'close']);
    expect(h.errors).toEqual([
      '[chreode] signoff was cancelled before the push; nothing was pushed or posted'
    ]);
  });

  it('cancelled while waiting for the first grant reports an interrupted step', async () => {
    const h = harness({}, [], {
      rejectAcquire: { at: 0, error: new SchedulerCancelled('cancelled') }
    });
    const report = await runSignoffReport(load(CONFIG), OPTS, h.deps);
    expect(report.exitCode).toBe(1);
    expect(report.steps.map((s) => s.outcome)).toEqual(['interrupted']);
    expect(h.events).toEqual(['open', 'close']);
  });
});
