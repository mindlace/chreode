import { join } from 'node:path';
import { HOOK_EVENTS } from '../scheduler/contract/index.js';
import type { CommandFn, HookInstallFlags } from '../scheduler/contract/index.js';
import { resolveDeps, type InstallDeps } from './deps.js';
import { logError } from './message.js';
import { planHookInstall } from './plan-hooks.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Why the settings cannot be extended safely, or null when their shape is fine. */
function shapeProblem(settings: unknown): string | null {
  if (!isObject(settings)) return 'is not a JSON object';
  const { hooks } = settings;
  if (hooks === undefined) return null;
  if (!isObject(hooks)) return 'has a hooks value that is not a JSON object';
  for (const event of HOOK_EVENTS) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) {
      return `has a hooks.${event} value that is not an array`;
    }
  }
  return null;
}

export const hookInstallCommand: CommandFn<HookInstallFlags, InstallDeps> = async (
  flags,
  _ctx,
  deps
) => {
  const d = resolveDeps(deps);
  const file = join(await d.root(), '.claude', 'settings.json');

  const text = await d.readFile(file);
  let settings: unknown = {};
  if (text !== null) {
    try {
      settings = JSON.parse(text);
    } catch (error) {
      logError(d.log, '.claude/settings.json does not parse: ', error);
      return 1;
    }
  }
  const problem = shapeProblem(settings);
  if (problem !== null) {
    d.log(`[chreode] .claude/settings.json ${problem}`);
    return 1;
  }

  const plan = planHookInstall(settings as Record<string, unknown>);
  if (plan.added.length === 0 && plan.updated.length === 0) {
    d.log('[chreode] .claude/settings.json: hooks already installed');
    return 0;
  }
  if (!flags.dryRun) await d.writeFile(file, JSON.stringify(plan.settings, null, 2) + '\n');
  const report = (verb: string, events: readonly string[]) => {
    if (events.length === 0) return;
    d.log(`[chreode] .claude/settings.json: ${verb} hooks for ${events.join(', ')}`);
  };
  report(flags.dryRun ? 'would add' : 'added', plan.added);
  report(flags.dryRun ? 'would update' : 'updated', plan.updated);
  return 0;
};
