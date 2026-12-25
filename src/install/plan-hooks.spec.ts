import { describe, expect, it } from 'vitest';
import { HOOK_COMMAND, HOOK_EVENTS } from '../scheduler/contract/index.js';
import { planHookInstall } from './plan-hooks.js';

const run = { type: 'command', command: HOOK_COMMAND };
const INSTALLED = {
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [run] }],
    SessionStart: [{ hooks: [run] }],
    SubagentStart: [{ hooks: [run] }]
  }
};
const hooksOf = (settings: Record<string, unknown>) => settings.hooks as Record<string, unknown[]>;

describe('planHookInstall', () => {
  it('adds all three events to an empty object, with keys in the spec order', () => {
    const plan = planHookInstall({});
    expect(plan.added).toEqual([...HOOK_EVENTS]);
    expect(plan.settings).toStrictEqual(INSTALLED);
    expect(JSON.stringify(plan.settings)).toBe(JSON.stringify(INSTALLED));
  });

  it('keeps other hooks and other keys', () => {
    const other = { matcher: 'Edit', hooks: [{ type: 'command', command: 'npm run lint' }] };
    const stop = [{ hooks: [{ type: 'command', command: 'say done' }] }];
    const plan = planHookInstall({
      permissions: { allow: ['Bash(ls)'] },
      hooks: { PreToolUse: [other], Stop: stop }
    });
    expect(plan.added).toEqual([...HOOK_EVENTS]);
    expect(plan.settings).toStrictEqual({
      permissions: { allow: ['Bash(ls)'] },
      hooks: {
        PreToolUse: [other, INSTALLED.hooks.PreToolUse[0]],
        Stop: stop,
        SessionStart: INSTALLED.hooks.SessionStart,
        SubagentStart: INSTALLED.hooks.SubagentStart
      }
    });
  });

  it.each(HOOK_EVENTS)('leaves %s alone when it already runs the hook', (event) => {
    const plan = planHookInstall({ hooks: { [event]: INSTALLED.hooks[event] } });
    expect(plan.added).toEqual(HOOK_EVENTS.filter((e) => e !== event));
    expect(plan.settings).toStrictEqual(INSTALLED);
  });

  it('gives a hook an earlier version wrote the current command, in place', () => {
    const old = { type: 'command', command: 'npx --no-install chreode hook', statusMessage: 'x' };
    const other = { type: 'command', command: 'say hi' };
    const plan = planHookInstall({
      hooks: { ...INSTALLED.hooks, PreToolUse: [{ matcher: 'Bash', hooks: [other, old] }] }
    });
    expect(plan.added).toEqual([]);
    expect(plan.updated).toEqual(['PreToolUse']);
    expect(hooksOf(plan.settings).PreToolUse).toStrictEqual([
      { matcher: 'Bash', hooks: [other, { ...old, command: HOOK_COMMAND }] }
    ]);
  });

  it('recognises the hook behind another runner', () => {
    const mine = [{ hooks: [{ type: 'command', command: 'bunx chreode hook' }] }];
    const plan = planHookInstall({ hooks: { SessionStart: mine } });
    expect(plan.added).toEqual(['PreToolUse', 'SubagentStart']);
    expect(hooksOf(plan.settings).SessionStart).toStrictEqual(mine);
  });

  it('does not mutate its input', () => {
    const input = { model: 'x', hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [] }] } };
    const before = structuredClone(input);
    planHookInstall(input);
    expect(input).toStrictEqual(before);
  });

  it('passes over entries it cannot read when it looks for the hook', () => {
    const odd = [
      null,
      'x',
      { matcher: 'Bash' },
      { hooks: [null, { type: 'command' }, { command: 7 }] }
    ];
    const plan = planHookInstall({ hooks: { PreToolUse: odd } });
    expect(plan.added).toContain('PreToolUse');
    expect(hooksOf(plan.settings).PreToolUse).toStrictEqual([
      ...odd,
      INSTALLED.hooks.PreToolUse[0]
    ]);
  });
});
