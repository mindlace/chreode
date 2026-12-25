import { describe, expect, it } from 'vitest';
import { HOOK_COMMAND } from '../scheduler/contract/index.js';
import { hookInstallCommand } from './hook-install.js';
import { memoryInstall } from './memory.js';

const SETTINGS = '/repo/.claude/settings.json';
const run = { type: 'command', command: HOOK_COMMAND };
const INSTALLED = {
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [run] }],
    SessionStart: [{ hooks: [run] }],
    SubagentStart: [{ hooks: [run] }]
  }
};
const withSettings = (text: string) => memoryInstall({ '.claude/settings.json': text });

describe('hookInstallCommand', () => {
  it('creates the file when it is missing', async () => {
    const m = memoryInstall();
    expect(await hookInstallCommand({}, null, m.deps)).toBe(0);
    expect(m.files.get(SETTINGS)).toBe(JSON.stringify(INSTALLED, null, 2) + '\n');
    expect(m.lines).toEqual([
      '[chreode] .claude/settings.json: added hooks for PreToolUse, SessionStart, SubagentStart'
    ]);
  });

  it('adds only the missing events to an existing file and keeps the rest', async () => {
    const m = withSettings(
      JSON.stringify({ model: 'x', hooks: { SessionStart: INSTALLED.hooks.SessionStart } })
    );
    expect(await hookInstallCommand({}, null, m.deps)).toBe(0);
    const text = m.files.get(SETTINGS)!;
    expect(JSON.parse(text)).toStrictEqual({ model: 'x', hooks: INSTALLED.hooks });
    expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2) + '\n');
    expect(m.lines).toEqual([
      '[chreode] .claude/settings.json: added hooks for PreToolUse, SubagentStart'
    ]);
  });

  it('says so and writes nothing when the hooks are already installed', async () => {
    const m = withSettings(JSON.stringify(INSTALLED));
    expect(await hookInstallCommand({}, null, m.deps)).toBe(0);
    expect(m.lines).toEqual(['[chreode] .claude/settings.json: hooks already installed']);
    expect(m.writes).toEqual([]);
  });

  it('updates the hooks an earlier version wrote', async () => {
    const old = JSON.stringify(INSTALLED).replaceAll(
      JSON.stringify(HOOK_COMMAND),
      JSON.stringify('npx --no-install chreode hook')
    );
    const m = withSettings(old);
    expect(await hookInstallCommand({}, null, m.deps)).toBe(0);
    expect(JSON.parse(m.files.get(SETTINGS)!)).toStrictEqual(INSTALLED);
    expect(m.lines).toEqual([
      '[chreode] .claude/settings.json: updated hooks for PreToolUse, SessionStart, SubagentStart'
    ]);
  });

  it.each([
    ['does not parse', '{ "hooks": '],
    ['is an array', '[]'],
    ['is null', 'null'],
    ['has a hooks array', '{"hooks":[]}'],
    ['has a hooks string', '{"hooks":"x"}'],
    ['has an event that is not an array', '{"hooks":{"SubagentStart":{}}}']
  ])('returns 1 and writes nothing when the file %s', async (_case, text) => {
    const m = withSettings(text);
    expect(await hookInstallCommand({}, null, m.deps)).toBe(1);
    expect(m.lines.join('\n')).toMatch(/^\[chreode\] .*settings\.json/);
    expect(m.writes).toEqual([]);
  });

  it('rejects when readFile rejects, logging and writing nothing', async () => {
    const m = memoryInstall(
      {},
      {
        readFile: async () => {
          throw new Error(`EACCES: ${SETTINGS}`);
        }
      }
    );
    await expect(hookInstallCommand({}, null, m.deps)).rejects.toThrow(`EACCES: ${SETTINGS}`);
    expect(m.lines).toEqual([]);
    expect(m.writes).toEqual([]);
  });

  it('--dry-run says what it would add and writes nothing', async () => {
    const m = memoryInstall();
    expect(await hookInstallCommand({ dryRun: true }, null, m.deps)).toBe(0);
    expect(m.lines).toEqual([
      '[chreode] .claude/settings.json: would add hooks for PreToolUse, SessionStart, SubagentStart'
    ]);
    expect(m.writes).toEqual([]);
  });
});
