import picomatch from 'picomatch';
import type {
  Matcher,
  ResolvedConfig,
  ResolvedStep,
  RuleConfig,
  StepContext
} from '../config/types.js';

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

/** What changed since a step last passed with this command, or null when no pass counts. */
export type PassedSince = (
  label: string,
  command: string
) => { sha: string; paths: string[]; versionOnly: string[] } | null;

export interface PlanInput {
  paths: readonly string[];
  full: boolean;
  skip: readonly string[];
  base: string;
  head: string;
  isWorktree: boolean;
  /** Changed package.json / package-lock.json paths whose only change is the version. */
  versionOnly: readonly string[];
  /** Omit to run every planned step, whatever passed before. */
  passedSince?: PassedSince;
}

export interface PlannedStep {
  label: string;
  command: string;
  policeStderr: boolean;
  timeoutMs: number;
  holds: string[];
  rerun: boolean;
  /** The steps of this plan that must end before this one starts. */
  after: string[];
}

export type SkipReason =
  | { kind: 'not-triggered' }
  | { kind: 'if-false' }
  | { kind: 'skip-flag' }
  | { kind: 'superseded'; by: string }
  | { kind: 'passed'; sha: string };

export interface Plan {
  triggers: string[];
  /** Changed paths no rule matched; each one fired every trigger. */
  unmatched: string[];
  /** Changed paths no rule matched that were version-only bumps; each fired only the
   *  config's versionBumpTriggers. */
  versionOnly: string[];
  steps: PlannedStep[];
  skipped: { label: string; reason: SkipReason }[];
  /** The steps to run and those skipped because they already passed, in config order: what a
   *  signoff of this plan vouches for. */
  covered: string[];
  /** Steps that would have run but for --skip: these go in the status description. */
  skippedByFlag: string[];
}

function tester(m: Matcher): (path: string) => boolean {
  if (typeof m === 'string') return picomatch(m, { dot: true });
  return (path) => {
    // A /g or /y RegExp carries lastIndex between calls; reset so every path is tested fresh.
    m.lastIndex = 0;
    return m.test(path);
  };
}

export function matchesAny(path: string, matchers: Matcher | Matcher[]): boolean {
  return (Array.isArray(matchers) ? matchers : [matchers]).some((m) => tester(m)(path));
}

export function matchRule(path: string, rules: readonly RuleConfig[]): RuleConfig | null {
  for (const rule of rules) {
    if (matchesAny(path, rule.match)) return rule;
  }
  return null;
}

export function allTriggers(steps: readonly ResolvedStep[]): string[] {
  return [...new Set(steps.flatMap((s) => s.when))].sort();
}

export interface VersionBumps {
  /** Paths whose only change is a version bump. */
  versionOnly: readonly string[];
  /** What such a path fires when no rule matched it. */
  versionBumpTriggers: readonly string[];
}

/** Rules can only make a run smaller by matching: an unmatched path fires everything,
 *  unless it is a version-only bump, which fires just the versionBumpTriggers. */
export function fireTriggers(
  paths: readonly string[],
  rules: readonly RuleConfig[],
  steps: readonly ResolvedStep[],
  bumps: VersionBumps = { versionOnly: [], versionBumpTriggers: [] }
): { triggers: string[]; unmatched: string[]; versionOnly: string[] } {
  const fired = new Set<string>();
  const unmatched: string[] = [];
  const versionOnly: string[] = [];
  const bumped = new Set(bumps.versionOnly);
  for (const path of paths) {
    const rule = matchRule(path, rules);
    let triggers: readonly string[];
    if (rule !== null) {
      triggers = rule.triggers;
    } else if (bumped.has(path)) {
      versionOnly.push(path);
      triggers = bumps.versionBumpTriggers;
    } else {
      unmatched.push(path);
      triggers = allTriggers(steps);
    }
    for (const t of triggers) fired.add(t);
  }
  return { triggers: [...fired].sort(), unmatched, versionOnly };
}

export function planSignoff(config: ResolvedConfig, input: PlanInput): Plan {
  const known = config.steps.map((s) => s.label);
  const unknownSkips = input.skip.filter((l) => !known.includes(l));
  if (unknownSkips.length > 0) {
    throw new PlanError(
      `--skip names unknown step(s): ${unknownSkips.join(', ')} (known: ${known.join(', ')})`
    );
  }
  const { triggers, unmatched, versionOnly } = input.full
    ? { triggers: allTriggers(config.steps), unmatched: [], versionOnly: [] }
    : fireTriggers(input.paths, config.rules, config.steps, {
        versionOnly: input.versionOnly,
        versionBumpTriggers: config.versionBumpTriggers
      });
  const ctx: StepContext = {
    base: input.base,
    head: input.head,
    paths: input.paths,
    triggers,
    isWorktree: input.isWorktree
  };
  const fired = new Set(triggers);
  const skipSet = new Set(input.skip);
  const skipped: Plan['skipped'] = [];
  const skippedByFlag: string[] = [];
  const survivors: ResolvedStep[] = [];
  for (const step of config.steps) {
    if (!step.when.some((t) => fired.has(t))) {
      skipped.push({ label: step.label, reason: { kind: 'not-triggered' } });
    } else if (step.if && !step.if(ctx)) {
      skipped.push({ label: step.label, reason: { kind: 'if-false' } });
    } else if (skipSet.has(step.label)) {
      skipped.push({ label: step.label, reason: { kind: 'skip-flag' } });
      skippedByFlag.push(step.label);
    } else {
      survivors.push(step);
    }
  }
  const surviving = new Set(survivors.map((s) => s.label));
  const steps: PlannedStep[] = [];
  const covered: string[] = [];
  for (const step of survivors) {
    const by = step.supersededBy.find((l) => surviving.has(l));
    if (by !== undefined) {
      skipped.push({ label: step.label, reason: { kind: 'superseded', by } });
      continue;
    }
    const command = typeof step.run === 'function' ? step.run(ctx) : step.run;
    if (typeof command !== 'string' || command.trim() === '') {
      throw new PlanError(`step "${step.label}": run() must return a non-empty command`);
    }
    covered.push(step.label);
    const passed = input.passedSince?.(step.label, command) ?? null;
    if (passed !== null) {
      const since = new Set(
        fireTriggers(passed.paths, config.rules, config.steps, {
          versionOnly: passed.versionOnly,
          versionBumpTriggers: config.versionBumpTriggers
        }).triggers
      );
      if (!step.when.some((t) => since.has(t))) {
        skipped.push({ label: step.label, reason: { kind: 'passed', sha: passed.sha } });
        continue;
      }
    }
    steps.push({
      label: step.label,
      command,
      policeStderr: step.policeStderr,
      timeoutMs: step.timeoutMs,
      holds: step.holds,
      rerun: step.rerun,
      after: step.after
    });
  }
  const planned = new Set(steps.map((s) => s.label));
  for (const step of steps) step.after = step.after.filter((label) => planned.has(label));
  return { triggers, unmatched, versionOnly, steps, skipped, covered, skippedByFlag };
}

export function describeSkip(reason: SkipReason): string {
  switch (reason.kind) {
    case 'not-triggered':
      return 'no relevant changes';
    case 'if-false':
      return '`if` returned false';
    case 'skip-flag':
      return '--skip';
    case 'superseded':
      return `superseded by ${reason.by}`;
    case 'passed':
      return `passed at ${reason.sha.slice(0, 7)}; nothing it reads has changed`;
  }
}
