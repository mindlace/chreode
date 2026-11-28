import type { MediatedCommand } from '../config/types.js';
import type { HookDecision } from '../scheduler/contract/index.js';
import { findProgram } from './program.js';
import type { Program } from './program.js';
import { MAX_NESTING, walkCommand } from './walk.js';
import type { SimpleCommand } from './walk.js';

export const REASON_UNANALYSED =
  '[chreode] this command could not be analysed, so it is refused. Run it in simpler pieces.';
export const REASON_HIDDEN =
  '[chreode] this command hides what it runs, so it is refused. Name the program directly.';

/** `[chreode] \`<match>\` runs through the test queue here. Use: <use>` */
export function reasonMediated(entry: MediatedCommand): string {
  return `[chreode] \`${entry.match}\` runs through the test queue here. Use: ${entry.use}`;
}

export type Finding =
  { kind: 'match'; entry: MediatedCommand; simple: boolean } | { kind: 'hidden' };

export type Inspection =
  | { analysed: false; findings: Finding[] } // did not parse, or nested past the limit
  | { analysed: true; findings: Finding[] };

type FoundProgram = Extract<Program, { kind: 'found' }>;

/** The first entry, in list order, that names this program or package script. */
function matchEntry(
  found: FoundProgram,
  mediate: readonly MediatedCommand[]
): MediatedCommand | undefined {
  if (found.program === 'chreode') return undefined;
  return mediate.find((entry) => {
    const words = entry.match.trim().split(/\s+/);
    if (words.length === 1) return found.program !== null && words[0] === found.program;
    return (
      words.length === 3 &&
      words[0] === 'npm' &&
      words[1] === 'run' &&
      found.script !== null &&
      words[2] === found.script
    );
  });
}

function isSimple(command: SimpleCommand, found: FoundProgram, sole: boolean): boolean {
  return sole && !command.assigns && !command.redirects && !command.substituted && !found.shellWord;
}

function inspectAt(source: string, mediate: readonly MediatedCommand[], depth: number): Inspection {
  const walk = walkCommand(source, depth);
  if (!walk.parsed) return { analysed: false, findings: [] };

  const findings: Finding[] = [];
  let analysed = true;
  for (const command of walk.commands) {
    const program = findProgram(command.words);
    if (program.kind === 'hidden') {
      findings.push({ kind: 'hidden' });
    } else if (program.kind === 'shell') {
      if (command.depth >= MAX_NESTING) {
        analysed = false;
        continue;
      }
      const inner = inspectAt(program.script, mediate, command.depth + 1);
      for (const finding of inner.findings) {
        findings.push(finding.kind === 'match' ? { ...finding, simple: false } : finding);
      }
      if (!inner.analysed) analysed = false;
    } else if (program.kind === 'found') {
      const entry = matchEntry(program, mediate);
      if (entry)
        findings.push({ kind: 'match', entry, simple: isSimple(command, program, walk.sole) });
    }
  }
  return { analysed: analysed && !walk.tooDeep, findings };
}

/** The one walk both decideCommand and analyseScript read. Never called with an empty list. */
export function inspect(source: string, mediate: readonly MediatedCommand[]): Inspection {
  return inspectAt(source, mediate, 0);
}

export function decideCommand(command: string, mediate: readonly MediatedCommand[]): HookDecision {
  if (mediate.length === 0) return { allow: true };
  const result = inspect(command, mediate);
  if (!result.analysed) return { allow: false, reason: REASON_UNANALYSED };
  const first = result.findings[0];
  if (!first) return { allow: true };
  return {
    allow: false,
    reason: first.kind === 'match' ? reasonMediated(first.entry) : REASON_HIDDEN
  };
}
