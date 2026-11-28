import type { MediatedCommand } from '../config/types.js';
import type { analyseScript } from '../hook/index.js';
import {
  LIFECYCLE_SCRIPTS,
  type ScriptChange,
  type ScriptSkip,
  type WrapPlan
} from '../scheduler/contract/index.js';

const PLAIN_WORD = /^[A-Za-z0-9_.:/@+][A-Za-z0-9_.:/@+-]*$/;

export function planWrap(
  scripts: Readonly<Record<string, unknown>>,
  mediate: readonly MediatedCommand[],
  analyse: typeof analyseScript
): WrapPlan {
  const entries = mediate.filter((entry) => !/\s/.test(entry.match));
  if (entries.length === 0) return { scripts: { ...scripts }, changes: [], skipped: [] };

  const out: Record<string, unknown> = {};
  const changes: ScriptChange[] = [];
  const skipped: ScriptSkip[] = [];
  const lifecycle: readonly string[] = LIFECYCLE_SCRIPTS;

  for (const [name, body] of Object.entries(scripts)) {
    out[name] = body;
    if (typeof body !== 'string') continue;
    const analysis = analyse(body, entries);
    if (analysis.kind === 'clear') continue;
    if (analysis.kind === 'unanalysable') {
      skipped.push({ name, match: null, reason: 'unanalysable' });
    } else if (lifecycle.includes(name)) {
      skipped.push({ name, match: analysis.match, reason: 'lifecycle' });
    } else if (!analysis.simple) {
      skipped.push({ name, match: analysis.match, reason: 'compound' });
    } else {
      const label = PLAIN_WORD.test(name) ? ` --label ${name}` : '';
      const to = `chreode run${label} -- ${body}`;
      out[name] = to;
      changes.push({ name, from: body, to });
    }
  }
  return { scripts: out, changes, skipped };
}
