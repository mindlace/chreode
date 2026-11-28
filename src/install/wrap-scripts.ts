import { join } from 'node:path';
import type {
  CommandFn,
  ScriptChange,
  ScriptSkip,
  WrapScriptsFlags
} from '../scheduler/contract/index.js';
import { resolveDeps, type InstallDeps } from './deps.js';
import { planWrap } from './plan-wrap.js';

const MAX_INDENT = 10;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const count = (n: number): string => `${n} ${n === 1 ? 'script' : 'scripts'}`;

/** The leading whitespace of the second line, or two spaces when that cannot be read. */
function indentOf(text: string): string {
  const second = text.split(/\r?\n/)[1] ?? '';
  const indent = /^[ \t]*/.exec(second)?.[0] ?? '';
  return indent === '' ? '  ' : indent.slice(0, MAX_INDENT);
}

function skipLine({ name, match, reason }: ScriptSkip): string {
  if (reason === 'compound') {
    return `[chreode] left ${name} alone: it runs \`${match}\` as part of a longer command. Give \`${match}\` a script of its own.`;
  }
  if (reason === 'lifecycle') {
    return `[chreode] left ${name} alone: it runs \`${match}\`, and npm runs this script by itself during install or publish.`;
  }
  return `[chreode] left ${name} alone: its command could not be analysed.`;
}

function render(pkg: Record<string, unknown>, text: string): string {
  const eol = /^[^\n]*\r\n/.test(text) ? '\r\n' : '\n';
  const body = JSON.stringify(pkg, null, indentOf(text)).replace(/\n/g, eol);
  return /\n$/.test(text) ? body + eol : body;
}

export const wrapScriptsCommand: CommandFn<WrapScriptsFlags, InstallDeps> = async (
  flags,
  _ctx,
  deps
) => {
  const d = resolveDeps(deps);
  const file = join(await d.root(), 'package.json');

  let text: string | null;
  try {
    text = await d.readFile(file);
  } catch (error) {
    d.log(`[chreode] package.json could not be read: ${(error as Error).message}`);
    return 1;
  }
  if (text === null) {
    d.log('[chreode] package.json not found');
    return 1;
  }
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    d.log(`[chreode] package.json does not parse: ${(error as Error).message}`);
    return 1;
  }
  if (!isObject(pkg)) {
    d.log('[chreode] package.json is not a JSON object');
    return 1;
  }
  if (pkg.scripts !== undefined && !isObject(pkg.scripts)) {
    d.log('[chreode] package.json has a scripts value that is not a JSON object');
    return 1;
  }
  const scripts = pkg.scripts ?? {};

  let mediate;
  try {
    mediate = await d.loadMediate(flags.config);
  } catch (error) {
    d.log(`[chreode] could not load the config: ${(error as Error).message}`);
    return 1;
  }
  const plan = planWrap(scripts, mediate, d.analyse);

  const dry = flags.check === true || flags.dryRun === true;
  const changes = new Map<string, ScriptChange>(plan.changes.map((c) => [c.name, c]));
  const skips = new Map<string, ScriptSkip>(plan.skipped.map((s) => [s.name, s]));
  for (const name of Object.keys(plan.scripts)) {
    const change = changes.get(name);
    const skip = skips.get(name);
    if (change) d.log(`[chreode] ${dry ? 'would wrap' : 'wrapped'} ${name}: ${change.to}`);
    else if (skip) d.log(skipLine(skip));
  }

  const n = plan.changes.length;
  if (n === 0) d.log('[chreode] package.json: nothing to wrap');
  else d.log(`[chreode] package.json: ${count(n)} ${dry ? 'would be wrapped' : 'wrapped'}`);

  if (flags.check) return n > 0 ? 1 : 0;
  if (flags.dryRun) return 0;
  if (n > 0) await d.writeFile(file, render({ ...pkg, scripts: plan.scripts }, text));
  return 0;
};
