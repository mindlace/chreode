import type { MediatedCommand } from '../config/types.js';
import type { ScriptAnalysis } from '../scheduler/contract/index.js';
import { inspect } from './decide.js';

/** Classifies the body of a package.json script against the mediated commands. */
export function analyseScript(body: string, mediate: readonly MediatedCommand[]): ScriptAnalysis {
  if (mediate.length === 0) return { kind: 'clear' };
  const result = inspect(body, mediate);
  for (const finding of result.findings) {
    if (finding.kind === 'match') {
      return { kind: 'mediated', match: finding.entry.match, simple: finding.simple };
    }
  }
  if (result.analysed && result.findings.length === 0) return { kind: 'clear' };
  return { kind: 'unanalysable' };
}
