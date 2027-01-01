import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { committedPaths } from '../git/change-set.js';
import { versionOnlyPaths } from '../git/version-only.js';
import type { Exec } from '../run/exec.js';
import type { StepResult } from '../scheduler/contract/index.js';
import type { PassedSince, PlannedStep } from './plan.js';

/** Some steps read published data, so a pass does not count forever. */
export const PASS_MAX_AGE_MS = 24 * 60 * 60_000;

export interface StepPass {
  label: string;
  command: string;
  /** The commit the step passed on. */
  sha: string;
  at: number;
}

/** The last clean pass of each step in this worktree. Every failure to read or write it ends
 *  in a step that runs again, never in a failed run. */
export interface PassStore {
  read(): StepPass[];
  record(pass: StepPass): void;
  forget(labels: readonly string[]): void;
}

function isPass(v: unknown): v is StepPass {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.label === 'string' &&
    typeof p.command === 'string' &&
    typeof p.sha === 'string' &&
    p.sha !== '' &&
    typeof p.at === 'number'
  );
}

/** The store in the worktree's own git directory: installed packages and other ignored files
 *  differ between worktrees, so a pass in one says nothing about another. */
export function passStore(
  exec: Exec,
  warn: (m: string) => void = (m) => console.warn(m)
): PassStore {
  const file = () =>
    exec('git', [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'chreode/passes.json'
    ]).trim();

  const read = (): StepPass[] => {
    try {
      const doc: unknown = JSON.parse(readFileSync(file(), 'utf8'));
      return Array.isArray(doc) ? doc.filter(isPass) : [];
    } catch {
      return [];
    }
  };

  const write = (passes: readonly StepPass[]): void => {
    try {
      const path = file();
      const tmp = `${path}.${process.pid}.tmp`;
      mkdirSync(dirname(path), { recursive: true });
      try {
        writeFileSync(tmp, JSON.stringify(passes, null, 2) + '\n');
        renameSync(tmp, path);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    } catch (err) {
      warn(
        `[chreode] could not update the record of passed steps: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  return {
    read,
    record: (pass) => write([...read().filter((p) => p.label !== pass.label), pass]),
    forget: (labels) => {
      const before = read();
      const kept = before.filter((p) => !labels.includes(p.label));
      if (kept.length < before.length) write(kept);
    }
  };
}

/** What changed between each step's last pass and `head`, for the plan. Null, so the step
 *  runs, when there is no pass of this command under PASS_MAX_AGE_MS old on an ancestor of
 *  `head`, or git cannot say. */
export function passedSince(
  store: PassStore,
  where: { head: string; now: number; exec: Exec }
): PassedSince {
  const { head, now, exec } = where;
  const passes = store.read();
  const changes = new Map<string, ReturnType<PassedSince>>();
  const changesSince = (sha: string): ReturnType<PassedSince> => {
    try {
      // Exits non-zero, so throws, when sha is unknown or not an ancestor.
      exec('git', ['merge-base', '--is-ancestor', sha, head]);
      const paths = committedPaths(sha, head, exec);
      return { sha, paths, versionOnly: versionOnlyPaths(sha, head, paths, exec) };
    } catch {
      return null;
    }
  };
  return (label, command) => {
    const pass = passes.find((p) => p.label === label);
    if (pass === undefined || pass.command !== command) return null;
    const age = now - pass.at;
    if (!(age >= 0 && age < PASS_MAX_AGE_MS)) return null;
    let found = changes.get(pass.sha);
    if (found === undefined) {
      found = changesSince(pass.sha);
      changes.set(pass.sha, found);
    }
    return found;
  };
}

/** Call before `steps` run: drops what is recorded of them, so a step that now fails cannot
 *  be skipped later on an older pass. The listener returned records each clean pass. */
export function passRecorder(
  store: PassStore,
  steps: readonly PlannedStep[],
  where: { head: string; now: () => number; exec: Exec }
): (result: StepResult) => void {
  const { head, now, exec } = where;
  store.forget(steps.map((s) => s.label));
  const isHead = (): boolean => {
    try {
      return (
        exec('git', ['status', '--porcelain']).trim() === '' &&
        exec('git', ['rev-parse', 'HEAD']).trim() === head
      );
    } catch {
      return false;
    }
  };
  return ({ label, outcome }) => {
    const step = steps.find((s) => s.label === label);
    if (step === undefined || outcome !== 'passed' || !isHead()) return;
    store.record({ label, command: step.command, sha: head, at: now() });
  };
}
