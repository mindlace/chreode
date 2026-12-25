import picomatch from 'picomatch';
import type {
  Matcher,
  ResolvedConfig,
  ResolvedStep,
  RuleConfig,
  StepContext
} from '../config/types.js';
import type { DependencyChange } from '../packages/change.js';
import { selectSteps, type SelectedBy, type Selection } from '../packages/select.js';

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

export interface PlanInput {
  paths: readonly string[];
  full: boolean;
  skip: readonly string[];
  base: string;
  head: string;
  isWorktree: boolean;
  /** Changed package.json / package-lock.json paths whose only change is the version. */
  versionOnly: readonly string[];
  /** The findings file, when its only change is what recording adds (see findingsOnlyPaths). */
  findingsOnly?: readonly string[];
  /** What changed among the npm packages, when steps can be chosen by it; else null. */
  dependencies?: DependencyChange | null;
}

export interface PlannedStep {
  label: string;
  command: string;
  policeStderr: boolean;
  timeoutMs: number;
  holds: string[];
  /** The packages the config declares for this step; absent when they are to be recorded. */
  packages?: string[];
}

export type SkipReason =
  | { kind: 'not-triggered' }
  | { kind: 'if-false' }
  | { kind: 'skip-flag' }
  | { kind: 'superseded'; by: string };

export interface Plan {
  triggers: string[];
  /** Changed paths no rule matched; each one fired every trigger. */
  unmatched: string[];
  /** Changed paths no rule matched that were version-only bumps; each fired only the
   *  config's versionBumpTriggers. */
  versionOnly: string[];
  /** The findings file, when no rule matched it and it only gained entries; it fired nothing. */
  findingsOnly: string[];
  /** Set when the changed packages chose steps, in place of firing every trigger. */
  packages: Selection | null;
  steps: PlannedStep[];
  skipped: { label: string; reason: SkipReason }[];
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
  /** Paths whose only change is to dependencies, whose steps are chosen apart from triggers. */
  dependencies?: readonly string[];
  /** What such a path fires when no rule matched it. */
  versionBumpTriggers: readonly string[];
}

/** Rules can only make a run smaller by matching: an unmatched path fires everything, unless
 *  it is a version-only bump or a dependency change, which fire just the versionBumpTriggers:
 *  the steps that check the file itself. */
export function fireTriggers(
  paths: readonly string[],
  rules: readonly RuleConfig[],
  steps: readonly ResolvedStep[],
  bumps: VersionBumps = { versionOnly: [], versionBumpTriggers: [] }
): { triggers: string[]; unmatched: string[]; versionOnly: string[]; dependencies: string[] } {
  const fired = new Set<string>();
  const unmatched: string[] = [];
  const versionOnly: string[] = [];
  const dependencies: string[] = [];
  const bumped = new Set(bumps.versionOnly);
  for (const path of paths) {
    const rule = matchRule(path, rules);
    let triggers: readonly string[];
    if (rule !== null) {
      triggers = rule.triggers;
    } else if (bumped.has(path)) {
      versionOnly.push(path);
      triggers = bumps.versionBumpTriggers;
    } else if (bumps.dependencies?.includes(path)) {
      dependencies.push(path);
      triggers = bumps.versionBumpTriggers;
    } else {
      unmatched.push(path);
      triggers = allTriggers(steps);
    }
    for (const t of triggers) fired.add(t);
  }
  return { triggers: [...fired].sort(), unmatched, versionOnly, dependencies };
}

export function planSignoff(config: ResolvedConfig, input: PlanInput): Plan {
  const known = config.steps.map((s) => s.label);
  const unknownSkips = input.skip.filter((l) => !known.includes(l));
  if (unknownSkips.length > 0) {
    throw new PlanError(
      `--skip names unknown step(s): ${unknownSkips.join(', ')} (known: ${known.join(', ')})`
    );
  }
  const findingsOnly = input.full
    ? []
    : (input.findingsOnly ?? []).filter((path) => matchRule(path, config.rules) === null);
  const paths = input.paths.filter((path) => !findingsOnly.includes(path));
  const change = input.full ? null : (input.dependencies ?? null);
  const { triggers, unmatched, versionOnly, dependencies } = input.full
    ? { triggers: allTriggers(config.steps), unmatched: [], versionOnly: [], dependencies: [] }
    : fireTriggers(paths, config.rules, config.steps, {
        versionOnly: input.versionOnly,
        dependencies: change?.paths ?? [],
        versionBumpTriggers: config.versionBumpTriggers
      });
  // A rule that matches both package files decides alone, as for any other path.
  const packages =
    change !== null && dependencies.length > 0 ? selectSteps(change, config.steps) : null;
  // A step its packages chose sees its own triggers as fired.
  const contextOf = (step: ResolvedStep): StepContext => ({
    base: input.base,
    head: input.head,
    paths: input.paths,
    triggers: packages?.steps[step.label]
      ? [...new Set([...triggers, ...step.when])].sort()
      : triggers,
    isWorktree: input.isWorktree
  });
  const fired = new Set(triggers);
  const skipSet = new Set(input.skip);
  const skipped: Plan['skipped'] = [];
  const skippedByFlag: string[] = [];
  const survivors: ResolvedStep[] = [];
  for (const step of config.steps) {
    if (!step.when.some((t) => fired.has(t)) && !packages?.steps[step.label]) {
      skipped.push({ label: step.label, reason: { kind: 'not-triggered' } });
    } else if (step.if && !step.if(contextOf(step))) {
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
  for (const step of survivors) {
    const by = step.supersededBy.find((l) => surviving.has(l));
    if (by !== undefined) {
      skipped.push({ label: step.label, reason: { kind: 'superseded', by } });
      continue;
    }
    const command = typeof step.run === 'function' ? step.run(contextOf(step)) : step.run;
    if (typeof command !== 'string' || command.trim() === '') {
      throw new PlanError(`step "${step.label}": run() must return a non-empty command`);
    }
    steps.push({
      label: step.label,
      command,
      policeStderr: step.policeStderr,
      timeoutMs: step.timeoutMs,
      holds: step.holds,
      ...(step.packages !== undefined ? { packages: step.packages } : {})
    });
  }
  return {
    triggers,
    unmatched,
    versionOnly,
    findingsOnly,
    packages,
    steps,
    skipped,
    skippedByFlag
  };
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
  }
}

export function describeSelection(by: SelectedBy): string {
  switch (by.kind) {
    case 'uses':
      return `uses ${by.names.join(', ')}`;
    case 'unwatched':
      return 'may use packages recording cannot see';
    case 'unrecorded':
      return 'its packages are not recorded yet';
    case 'unknown-change':
      return `cannot tell which steps the change affects: ${by.why}`;
  }
}
