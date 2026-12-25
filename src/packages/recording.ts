import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANY_PACKAGE,
  FINDINGS_FILE,
  formatFindings,
  onlyAdds,
  parseFindings,
  unionFindings,
  type Findings
} from './findings.js';
import { LOCKFILE, LockfileError, parseLockfile, rootsOf, type LockPackages } from './lockfile.js';
import { commandWords, programsIn, unrecordable } from './recorder.js';

export interface RecordedStep {
  label: string;
  command: string;
}

export interface NewFindings {
  /** The findings file as it should now read. */
  text: string;
  /** Per step, what was not in the file before. A step new to the file is here even if it
   *  uses nothing. */
  added: Findings;
  /** Per step marked ANY_PACKAGE in this run, what could not be seen. */
  gaps: Record<string, string[]>;
}

/** Records the packages each step opens during one signoff. */
export interface Recording {
  /** What to add to the step's environment, given the NODE_OPTIONS it would have had. */
  env(label: string, nodeOptions: string | undefined): Record<string, string>;
  /** What these steps, all of which passed, add to the findings; null when nothing. */
  result(steps: readonly RecordedStep[]): NewFindings | null;
  close(): void;
}

/** What `before` lacks of `now`; a step it lacks is included even if it uses nothing. */
function gained(before: Findings, now: Findings): Findings {
  const added: Findings = {};
  for (const [label, names] of Object.entries(now)) {
    const known = before[label];
    const fresh = names.filter((name) => !known?.includes(name));
    if (known === undefined || fresh.length > 0) added[label] = fresh;
  }
  return added;
}

/** `recorded` (what one signoff adds to the file's `current` findings) plus `more`; null when
 *  the file already has it all. */
export function addFindings(
  recorded: NewFindings | null,
  current: Findings,
  more: Findings
): NewFindings | null {
  const all = unionFindings(recorded !== null ? parseFindings(recorded.text) : current, more);
  if (onlyAdds(all, current)) return null;
  return { text: formatFindings(all), added: gained(current, all), gaps: recorded?.gaps ?? {} };
}

function recorderUrl(root: string, out: string): string {
  // Beside this module: .ts when chreode runs from source, .js when built.
  const url = new URL(import.meta.url.replace(/recording\.(ts|js)(\?.*)?$/, 'recorder.$1'));
  url.search = new URLSearchParams({ root, out }).toString();
  return url.href;
}

function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Start recording for the repo at `cwd`. Null when the repo has no findings file, or has no
 * lockfile recording can use, or this Node cannot be recorded (`warn` says which). Throws a FindingsError for a findings file
 * that cannot be read as one.
 */
export function startRecording(
  cwd: string,
  warn: (m: string) => void,
  nodeVersion: string = process.version
): Recording | null {
  const text = readIfPresent(join(cwd, FINDINGS_FILE));
  if (text === null) return null;
  const before = parseFindings(text);
  // Not recorded as a gap: that would mark every step for everyone, for one machine's Node.
  const reason = unrecordable(nodeVersion);
  if (reason !== null) {
    warn(`[chreode] not recording the packages steps use: ${reason}`);
    return null;
  }
  let packages: LockPackages;
  try {
    const lock = readIfPresent(join(cwd, LOCKFILE));
    if (lock === null) throw new LockfileError(`there is no ${LOCKFILE}`);
    packages = parseLockfile(lock);
  } catch (err) {
    if (!(err instanceof LockfileError)) throw err;
    warn(`[chreode] not recording the packages steps use: ${err.message}`);
    return null;
  }

  const root = realpathSync(cwd);
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'chreode-packages-'));
  const outs = new Map<string, string>();
  const outFor = (label: string): string => {
    let out = outs.get(label);
    if (out === undefined) {
      out = join(dir, `${outs.size}.txt`);
      outs.set(label, out);
    }
    return out;
  };

  const observed = (step: RecordedStep): { names: string[]; gaps: string[] } => {
    const lines = (readIfPresent(outFor(step.label)) ?? '').split('\n');
    const of = (kind: string) =>
      lines.filter((l) => l.startsWith(`${kind} `)).map((l) => l.slice(kind.length + 1));
    // The shell chreode starts is not a Node process, so its command is read here.
    const programs = programsIn(root, commandWords(step.command), root);
    const gaps = [...new Set([...of('gap'), ...programs.runtimes])].sort();
    const names = rootsOf(packages, [...of('package'), ...programs.keys]);
    return { names: gaps.length > 0 ? [ANY_PACKAGE, ...names] : names, gaps };
  };

  return {
    env: (label, nodeOptions) => ({
      NODE_OPTIONS: [nodeOptions, `--import=${recorderUrl(root, outFor(label))}`]
        .filter((part) => part !== undefined && part !== '')
        .join(' ')
    }),
    result: (steps) => {
      const now: Findings = {};
      const gaps: Record<string, string[]> = {};
      for (const step of steps) {
        const seen = observed(step);
        now[step.label] = seen.names;
        if (seen.gaps.length > 0) gaps[step.label] = seen.gaps;
      }
      if (onlyAdds(now, before)) return null;
      return {
        text: formatFindings(unionFindings(before, now)),
        added: gained(before, now),
        gaps
      };
    },
    close: () => rmSync(dir, { recursive: true, force: true })
  };
}
