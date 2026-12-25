import { HOOK_COMMAND, HOOK_EVENTS, OLD_HOOK_COMMANDS } from '../scheduler/contract/index.js';
import type { HookEvent, HookPlan } from '../scheduler/contract/index.js';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function runsChreodeHook(groups: unknown[]): boolean {
  return groups.some(
    (group) =>
      isObject(group) &&
      Array.isArray(group.hooks) &&
      group.hooks.some(
        (hook) =>
          isObject(hook) &&
          typeof hook.command === 'string' &&
          hook.command.includes('chreode hook')
      )
  );
}

/** Gives each hook an earlier version wrote the current command; true when there was one. */
function updateOldHooks(groups: unknown[]): boolean {
  let updated = false;
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks)) continue;
    for (const hook of group.hooks) {
      if (!isObject(hook) || !OLD_HOOK_COMMANDS.includes(hook.command as string)) continue;
      hook.command = HOOK_COMMAND;
      updated = true;
    }
  }
  return updated;
}

function entryFor(event: HookEvent): Json {
  const hooks = [{ type: 'command', command: HOOK_COMMAND }];
  return event === 'PreToolUse' ? { matcher: 'Bash', hooks } : { hooks };
}

export function planHookInstall(settings: Readonly<Record<string, unknown>>): HookPlan {
  const next = structuredClone(settings) as Json;
  const hooks: Json = isObject(next.hooks) ? next.hooks : {};
  const added: HookEvent[] = [];
  const updated: HookEvent[] = [];
  for (const event of HOOK_EVENTS) {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    if (updateOldHooks(groups)) updated.push(event);
    if (runsChreodeHook(groups)) continue;
    hooks[event] = [...groups, entryFor(event)];
    added.push(event);
  }
  next.hooks = hooks;
  return { settings: next, added, updated };
}
