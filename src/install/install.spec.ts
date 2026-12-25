import { describe, expect, it } from 'vitest';
import type { analyseScript } from '../hook/index.js';
import type { InstallDeps } from './deps.js';
import { installCommand } from './install.js';
import { memoryInstall } from './memory.js';

const analyse: typeof analyseScript = (body) =>
  body === 'tsc' ? { kind: 'mediated', match: 'tsc', simple: true } : { kind: 'clear' };
const PKG_TEXT = '{\n  "scripts": {\n    "typecheck": "tsc"\n  }\n}\n';
const setup = (
  files: Record<string, string> = { 'package.json': PKG_TEXT },
  extra: Partial<InstallDeps> = {}
) =>
  memoryInstall(files, {
    loadMediate: async () => [{ match: 'tsc', use: 'npm run typecheck' }],
    analyse,
    ...extra
  });

const summary = (wrap: string, hook: string, protect: string) =>
  `[chreode] install: wrap-scripts ${wrap}, hook install ${hook}, record skipped, protect ${protect}`;
const review = (files: string) => `[chreode] review and commit: ${files}`;
const NO_MEDIATE =
  '[chreode] chreode.config.ts has no `mediate` list, so no script is wrapped and the hook refuses nothing.';
const noGate = (file: string, label: string) =>
  `[chreode] ${file} has no gate. Add: import { gate } from '@mindlace/chreode/gate'; gate({ label: '${label}' });`;

describe('installCommand', () => {
  it('runs all three parts and names the files written', async () => {
    const m = setup();
    expect(await installCommand({ repo: 'o/n', config: 'c.ts' }, null, m.deps)).toBe(0);
    expect(m.files.get('/repo/package.json')).toContain('chreode run --label typecheck -- tsc');
    expect(m.files.has('/repo/.claude/settings.json')).toBe(true);
    expect(m.protectCalls).toHaveLength(1);
    expect(m.protectCalls[0]).toMatchObject({ repo: 'o/n', config: 'c.ts' });
    expect(m.lines.slice(-2)).toEqual([
      summary('ok', 'ok', 'ok'),
      review('package.json, .claude/settings.json')
    ]);
  });

  it('carries on when wrap-scripts fails', async () => {
    const m = setup({});
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.protectCalls).toHaveLength(1);
    expect(m.lines.slice(-2)).toEqual([
      summary('failed', 'ok', 'ok'),
      review('.claude/settings.json')
    ]);
  });

  it('carries on when hook install fails', async () => {
    const m = setup({ 'package.json': PKG_TEXT, '.claude/settings.json': '[]' });
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.protectCalls).toHaveLength(1);
    expect(m.lines.slice(-2)).toEqual([summary('ok', 'failed', 'ok'), review('package.json')]);
  });

  it('returns 1 when protect returns non-zero', async () => {
    const m = setup(undefined, { protect: async () => 1 });
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.lines).toContain(summary('ok', 'ok', 'failed'));
  });

  it('prints the message of a part that throws, and still runs the later parts', async () => {
    const m = setup(undefined, {
      readFile: async (path) => {
        if (path.endsWith('package.json')) throw new Error('EACCES: package.json');
        return null;
      }
    });
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.lines).toContain('[chreode] EACCES: package.json');
    expect(m.protectCalls).toHaveLength(1);
    expect(m.lines).toContain(summary('failed', 'ok', 'ok'));
  });

  it('counts a protect that throws as failed', async () => {
    const m = setup(undefined, {
      protect: async () => {
        throw new Error('gh: command not found');
      }
    });
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.lines).toContain('[chreode] gh: command not found');
    expect(m.lines).toContain(summary('ok', 'ok', 'failed'));
  });

  it('prefixes every line of a multi-line error message', async () => {
    const m = setup(undefined, {
      protect: async () => {
        throw new Error('first\nsecond');
      }
    });
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.lines).toContain('[chreode] first');
    expect(m.lines).toContain('[chreode] second');
  });

  it('prints a thrown non-Error as its string', async () => {
    const m = setup(undefined, {
      loadMediate: async () => {
        throw 'config exploded';
      }
    });
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.lines).toContain('[chreode] could not load the config: config exploded');
  });

  it('--no-protect skips the third part', async () => {
    const m = setup();
    expect(await installCommand({ protect: false }, null, m.deps)).toBe(0);
    expect(m.protectCalls).toEqual([]);
    expect(m.lines).toContain(summary('ok', 'ok', 'skipped'));
  });

  it('--dry-run reaches all three parts and writes nothing', async () => {
    const m = setup();
    expect(await installCommand({ dryRun: true }, null, m.deps)).toBe(0);
    expect(m.writes).toEqual([]);
    expect(m.protectCalls[0]).toMatchObject({ dryRun: true });
    expect(m.lines).toContain(
      '[chreode] would wrap typecheck: chreode run --label typecheck -- tsc'
    );
    expect(m.lines).toContain(
      '[chreode] .claude/settings.json: would add hooks for PreToolUse, SessionStart, SubagentStart'
    );
    expect(m.lines.at(-1)).toBe(summary('ok', 'ok', 'ok'));
  });

  it('reports each runner config in the root that has no gate, in file name order', async () => {
    const m = setup({
      'package.json': PKG_TEXT,
      'vitest.config.ts': 'export default {};',
      'vitest.config.e2e.ts': "gate({ label: 'e2e' });",
      'vitest.setup.ts': '',
      'playwright.config.ts': 'export default {};'
    });
    expect(await installCommand({ protect: false }, null, m.deps)).toBe(0);
    expect(m.lines.slice(-4)).toEqual([
      noGate('playwright.config.ts', 'e2e'),
      noGate('vitest.config.ts', 'unit'),
      summary('ok', 'ok', 'skipped'),
      review('package.json, .claude/settings.json')
    ]);
  });

  it('says so when the mediate list is empty', async () => {
    const m = setup(undefined, { loadMediate: async () => [] });
    expect(await installCommand({}, null, m.deps)).toBe(0);
    expect(m.lines.slice(-3)).toEqual([
      NO_MEDIATE,
      summary('ok', 'ok', 'ok'),
      review('.claude/settings.json')
    ]);
  });

  it('prints no mediate line when the config does not load', async () => {
    const m = setup(undefined, {
      loadMediate: async () => {
        throw new Error('bad config');
      }
    });
    expect(await installCommand({}, null, m.deps)).toBe(1);
    expect(m.lines).not.toContain(NO_MEDIATE);
    expect(m.lines).toContain(summary('failed', 'ok', 'ok'));
  });

  it('keeps its exit code when the gate report cannot list the root', async () => {
    const m = setup(undefined, {
      listDir: async () => {
        throw new Error('EACCES');
      }
    });
    expect(await installCommand({}, null, m.deps)).toBe(0);
    expect(m.lines).toContain(summary('ok', 'ok', 'ok'));
  });
});
