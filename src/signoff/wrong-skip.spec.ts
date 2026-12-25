import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveTiming, type ResolvedConfig, type ResolvedStep } from '../config/types.js';
import type { Exec } from '../run/exec.js';
import { findWrongSkip, suspectSkips, type WrongSkipDeps } from './wrong-skip.js';

const step = (label: string, when: string[]): ResolvedStep => ({
  label,
  run: ({ head }) => `${label} ${head}`,
  when,
  supersededBy: [],
  policeStderr: false,
  timeoutMs: 1000,
  holds: []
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
    { match: 'docs/**', triggers: [] },
    { match: 'src/**', triggers: ['test'] }
  ],
  steps: [step('lint', ['lint']), step('test', ['test'])]
};

describe('wrong skips', () => {
  let repo: string;
  let exec: Exec;
  const git = (...args: string[]) => exec('git', args).trim();
  const versions = { linter: 1, hidden: 1, runner: 1 };

  const write = (file: string, text: string) => writeFileSync(join(repo, file), text);
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  /** Commit the package files with these versions; nothing else changes. */
  const update = (over: Partial<typeof versions>): string => {
    Object.assign(versions, over);
    const devDependencies = Object.fromEntries(
      Object.entries(versions).map(([name, v]) => [name, `^${v}`])
    );
    write('package.json', JSON.stringify({ name: 'w', devDependencies }));
    write(
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'w', devDependencies },
          ...Object.fromEntries(
            Object.entries(versions).map(([name, v]) => [
              `node_modules/${name}`,
              { version: `${v}` }
            ])
          )
        }
      })
    );
    return commit(`update ${Object.keys(over).join(' ')}`);
  };
  const edit = (file: string): string => {
    writeFileSync(join(repo, file), `${git('rev-parse', 'HEAD')}\n`);
    return commit(`edit ${file}`);
  };
  /** What main's signoff leaves behind. */
  const land = () => git('update-ref', 'refs/remotes/origin/main', 'main');
  const signOff = () => git('notes', '--ref=chreode', 'add', '-m', 'x', 'HEAD');

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'chreode-skips-'));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
    );
    exec = (file, args) =>
      execFileSync(file, [...args], {
        cwd: repo,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'a@example.com');
    git('config', 'user.name', 'A');
    git('config', 'commit.gpgsign', 'false');
    mkdirSync(join(repo, 'src'));
    mkdirSync(join(repo, 'docs'));
    // `test` uses `hidden` too, but the recording missed it.
    const steps = { lint: ['hidden', 'linter'], test: ['runner'] };
    write('chreode.deps.json', JSON.stringify({ version: 1, steps }));
    Object.assign(versions, { linter: 1, hidden: 1, runner: 1 });
    update({ linter: 1 });
    edit('src/a.ts');
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  /** `test` passes in a tree when `works` says so of the versions installed there. */
  function trial(works: (v: Record<string, string>) => boolean, installs = true) {
    const runs: string[] = [];
    const logs: string[] = [];
    const trees = new Set<string>();
    const deps: WrongSkipDeps = {
      exec,
      install: async () => installs,
      runStep: async (_step, command, { cwd, sha }) => {
        trees.add(cwd);
        const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8')) as {
          packages: Record<string, { version: string }>;
        };
        const v = Object.fromEntries(
          Object.entries(lock.packages).map(([key, e]) => [
            key.replace('node_modules/', ''),
            e.version
          ])
        );
        expect(command).toBe(`test ${sha}`);
        runs.push(`${git('log', '-1', '--format=%s', sha)} with hidden ${v.hidden}`);
        return works(v);
      },
      log: (m) => void logs.push(m)
    };
    return { deps, runs, logs, trees };
  }

  it('suspects the skips since the step last ran, and no others', () => {
    update({ hidden: 2 });
    edit('src/b.ts'); // `test` ran here.
    const first = update({ linter: 2 });
    edit('docs/a.md');
    const second = update({ hidden: 3 });
    land();
    git('checkout', '-q', '-b', 'feature');
    edit('src/c.ts');
    const { onBase, onBranch } = suspectSkips(CONFIG, 'test', exec);
    expect(onBranch).toEqual([]);
    expect(onBase).toEqual([
      { sha: second, names: ['hidden'] },
      { sha: first, names: ['linter'] }
    ]);
  });

  it('with no skip to suspect, runs nothing', async () => {
    update({ runner: 2 });
    land();
    git('checkout', '-q', '-b', 'feature');
    edit('src/c.ts');
    const t = trial(() => false);
    expect(await findWrongSkip(CONFIG, 'test', t.deps)).toBeNull();
    expect(t.runs).toEqual([]);
    expect(t.logs).toEqual([]);
  });

  it('names the packages when the step fails on main and passes with the older ones', async () => {
    update({ hidden: 2 });
    land();
    git('checkout', '-q', '-b', 'feature');
    edit('src/c.ts');
    const t = trial((v) => v.hidden === '1');
    expect(await findWrongSkip(CONFIG, 'test', t.deps)).toEqual(['hidden']);
    expect(t.runs).toEqual(['update hidden with hidden 2', 'update hidden with hidden 1']);
    // Nothing is left behind, and the checkout is as it was.
    for (const tree of t.trees) expect(existsSync(tree)).toBe(false);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('blames the branch when the step passes on main', async () => {
    update({ hidden: 2 });
    land();
    git('checkout', '-q', '-b', 'feature');
    edit('src/c.ts');
    const t = trial(() => true);
    expect(await findWrongSkip(CONFIG, 'test', t.deps)).toBeNull();
    expect(t.runs).toHaveLength(1);
    expect(t.logs.at(-1)).toContain("this branch's own");
  });

  it('leaves the skips alone when older packages do not help, or cannot be installed', async () => {
    update({ hidden: 2 });
    land();
    git('checkout', '-q', '-b', 'feature');
    edit('src/c.ts');
    const t = trial(() => false);
    expect(await findWrongSkip(CONFIG, 'test', t.deps)).toBeNull();
    expect(t.runs).toHaveLength(2);
    const broken = trial(() => true, false);
    expect(await findWrongSkip(CONFIG, 'test', broken.deps)).toBeNull();
    expect(broken.runs).toEqual([]);
  });

  it('a skip already signed off on this branch is tried with the code of the branch', async () => {
    land();
    git('checkout', '-q', '-b', 'feature');
    update({ hidden: 2 });
    signOff();
    edit('src/c.ts');
    const t = trial((v) => v.hidden === '1');
    expect(await findWrongSkip(CONFIG, 'test', t.deps)).toEqual(['hidden']);
    expect(t.runs).toEqual(['edit src/c.ts with hidden 1']);
  });
});
