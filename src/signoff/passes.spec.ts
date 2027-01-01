import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveTiming, type ResolvedConfig, type ResolvedStep } from '../config/types.js';
import type { Exec } from '../run/exec.js';
import type { StepResult } from '../scheduler/contract/index.js';
import { PASS_MAX_AGE_MS, passRecorder, passStore, passedSince, type StepPass } from './passes.js';
import { planSignoff, type Plan } from './plan.js';

const step = (label: string, when: string, supersededBy: string[] = []): ResolvedStep => ({
  label,
  run: `run ${label}`,
  when: [when],
  supersededBy,
  after: [],
  policeStderr: false,
  timeoutMs: 1000,
  holds: [],
  rerun: true
});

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
    { match: 'src/**', triggers: ['format', 'lint', 'unit'] },
    { match: 'e2e/**', triggers: ['e2e'] },
    { match: 'docs/**', triggers: [] }
  ],
  steps: [
    step('format', 'format', ['lint']),
    step('lint', 'lint'),
    step('unit', 'unit'),
    step('e2e', 'e2e')
  ]
};

const NOW = 1_000_000_000_000;

let dir: string;
let exec: Exec;
let base: string;
let warnings: string[];

const git = (...args: string[]) => exec('git', args).trim();
const head = () => git('rev-parse', 'HEAD');
const store = () => passStore(exec, (m) => void warnings.push(m));
const passesFile = () => join(dir, '.git/chreode/passes.json');

function write(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function commit(path: string, text: string): string {
  write(path, text);
  git('add', '-A');
  git('commit', '-q', '-m', path);
  return head();
}

function plan(now = NOW): Plan {
  const at = head();
  return planSignoff(CONFIG, {
    paths: git('diff', '--name-only', `${base}..${at}`).split('\n'),
    full: false,
    skip: [],
    base,
    head: at,
    isWorktree: false,
    versionOnly: [],
    passedSince: passedSince(store(), { head: at, now, exec })
  });
}

const runs = (now?: number) => plan(now).steps.map((s) => s.label);

function ends(p: Plan, outcomes: Record<string, StepResult['outcome']>): void {
  const record = passRecorder(store(), p.steps, { head: head(), now: () => NOW, exec });
  for (const [label, outcome] of Object.entries(outcomes)) {
    record({ label, outcome, exitCode: 0, durationMs: 1, waitMs: 0, rerun: null });
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chreode-passes-'));
  warnings = [];
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  exec = (file, args) =>
    execFileSync(file, [...args], {
      cwd: dir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'me@example.com');
  git('config', 'user.name', 'me');
  git('config', 'commit.gpgsign', 'false');
  base = commit('docs/a.md', 'a');
  commit('src/x.ts', '1');
  commit('e2e/x.ts', '1');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the plan after some steps passed', () => {
  it('a rerun at the same commit runs only what had not passed', () => {
    const first = plan();
    expect(first.steps.map((s) => s.label)).toEqual(['lint', 'unit', 'e2e']);
    ends(first, { lint: 'passed', unit: 'passed', e2e: 'failed' });
    const again = plan();
    expect(again.steps.map((s) => s.label)).toEqual(['e2e']);
    expect(again.covered).toEqual(['lint', 'unit', 'e2e']);
  });

  it('a skipped lint does not bring back format', () => {
    ends(plan(), { lint: 'passed' });
    expect(plan().skipped).toContainEqual({
      label: 'format',
      reason: { kind: 'superseded', by: 'lint' }
    });
  });

  it('a fix reruns the steps it triggers and no others', () => {
    ends(plan(), { lint: 'passed', unit: 'passed', e2e: 'failed' });
    commit('e2e/x.ts', '2');
    expect(runs()).toEqual(['e2e']);
    commit('src/x.ts', '2');
    expect(runs()).toEqual(['lint', 'unit', 'e2e']);
  });

  it('changes merged in count', () => {
    ends(plan(), { lint: 'passed', unit: 'passed', e2e: 'passed' });
    git('checkout', '-q', '-b', 'other', base);
    commit('src/other.ts', '1');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-edit', 'other');
    expect(runs()).toEqual(['lint', 'unit']);
  });

  it('an unmatched path reruns everything', () => {
    ends(plan(), { lint: 'passed', unit: 'passed', e2e: 'passed' });
    commit('Makefile', 'x');
    expect(runs()).toEqual(['lint', 'unit', 'e2e']);
  });

  it('a pass on a commit that is no longer an ancestor, or is unknown, is ignored', () => {
    ends(plan(), { lint: 'passed', unit: 'passed' });
    git('commit', '-q', '--amend', '-m', 'amended');
    store().record({ label: 'e2e', command: 'run e2e', sha: 'f'.repeat(40), at: NOW });
    expect(runs()).toEqual(['lint', 'unit', 'e2e']);
  });

  it('a pass 24 hours old, from the future, or of another command is ignored', () => {
    ends(plan(), { lint: 'passed', unit: 'passed', e2e: 'passed' });
    expect(runs(NOW + PASS_MAX_AGE_MS - 1)).toEqual([]);
    expect(runs(NOW + PASS_MAX_AGE_MS)).toEqual(['lint', 'unit', 'e2e']);
    expect(runs(NOW - 1)).toEqual(['lint', 'unit', 'e2e']);
    store().record({ label: 'e2e', command: 'run e2e --old', sha: head(), at: NOW });
    expect(runs()).toEqual(['e2e']);
  });
});

describe('passRecorder', () => {
  it('records only an outcome of exactly passed', () => {
    ends(plan(), { lint: 'passed-on-rerun', unit: 'allowed-stderr', e2e: 'interrupted' });
    expect(store().read()).toEqual([]);
  });

  it('records nothing when the tree was edited during the step', () => {
    const p = plan();
    write('src/x.ts', 'edited');
    ends(p, { lint: 'passed' });
    expect(store().read()).toEqual([]);
  });

  it('records nothing when HEAD moved during the step', () => {
    const p = plan();
    const record = passRecorder(store(), p.steps, { head: head(), now: () => NOW, exec });
    commit('src/x.ts', 'edited');
    record({
      label: 'lint',
      outcome: 'passed',
      exitCode: 0,
      durationMs: 1,
      waitMs: 0,
      rerun: null
    });
    expect(store().read()).toEqual([]);
  });

  it('a step that runs again and fails loses its earlier pass', () => {
    const p = plan();
    ends(p, { lint: 'passed', unit: 'passed' });
    // As --full does: every step again, at the same commit.
    ends(p, { lint: 'passed', unit: 'failed' });
    expect(store().read()).toEqual([{ label: 'lint', command: 'run lint', sha: head(), at: NOW }]);
  });
});

describe('passStore', () => {
  const pass = (over: Partial<StepPass> = {}): StepPass => ({
    label: 'lint',
    command: 'c',
    sha: 's',
    at: 1,
    ...over
  });

  it('keeps one record per label', () => {
    store().record(pass());
    store().record(pass({ label: 'unit' }));
    store().record(pass({ sha: 't' }));
    expect(store().read()).toEqual([pass({ label: 'unit' }), pass({ sha: 't' })]);
  });

  it('is the worktree’s own', () => {
    store().record(pass());
    const other = join(dir, 'wt');
    git('worktree', 'add', '-q', other);
    const inOther: Exec = (file, args) => exec(file, ['-C', other, ...args]);
    expect(passStore(inOther).read()).toEqual([]);
  });

  it('a missing or broken file, or entry, reads as no pass', () => {
    expect(store().read()).toEqual([]);
    store().record(pass());
    const text = readFileSync(passesFile(), 'utf8');
    for (const broken of ['', text.slice(0, -5), '{}', 'null', '[null, {"label":"lint"}]']) {
      writeFileSync(passesFile(), broken);
      expect(store().read()).toEqual([]);
    }
  });

  it('a failed write is a warning', () => {
    writeFileSync(join(dir, '.git/chreode'), 'in the way');
    store().record(pass());
    expect(warnings).toHaveLength(1);
    expect(existsSync(passesFile())).toBe(false);
  });
});
