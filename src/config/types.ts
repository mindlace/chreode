/** A path matcher: a picomatch glob (dotfiles match) or a RegExp tested against the
 *  repo-relative POSIX path. */
export type Matcher = string | RegExp;

/** What a step's `run` function and `if` predicate see. */
export interface StepContext {
  base: string;
  head: string;
  paths: readonly string[];
  triggers: readonly string[];
  isWorktree: boolean;
}

/** First matching rule wins. `triggers: []` means "matched, nothing to run". */
export interface RuleConfig {
  match: Matcher | Matcher[];
  triggers: string[];
}

export interface StepConfig {
  /** Unique, no whitespace. Used by --skip, the note and the status description. */
  label: string;
  run: string | ((ctx: StepContext) => string);
  /** Planned when any listed trigger fired. */
  when: string[];
  if?: (ctx: StepContext) => boolean;
  /** Dropped when any listed step label is also going to run. */
  supersededBy?: string[];
  /** Waits until each of these steps that is planned has ended, passed or failed. Steps run side
   *  by side, so those that write the same files need it. */
  after?: string[];
  /** Capture stderr; a clean exit with non-allowlisted stderr fails the step. */
  policeStderr?: boolean;
  /** Hard wall-clock ceiling; the step's process group is SIGKILLed past it. */
  timeoutMs?: number;
  /** Resources this step holds while it runs, e.g. `port:4173`. No whitespace. */
  holds?: string[];
  /** Whether a failure beside other work is rerun once; default true. False suits a step that
   *  gives the same answer every time, such as lint. */
  rerun?: boolean;
}

export interface AllowlistEntry {
  /** A stderr line (ANSI-stripped) matching this pattern is benign. */
  pattern: RegExp;
  /** Why this noise is unavoidable. Required: allowlisting is a reviewed decision. */
  reason: string;
}

export interface ProtectionConfig {
  /** Shallow-merged over the default branch-protection payload. */
  branch?: Record<string, unknown>;
  /** Shallow-merged over the default repository merge settings. */
  repo?: Record<string, unknown>;
}

/** Presence turns flake tracking on: retried-then-passed tests become GitHub issues. */
export interface FlakesConfig {
  /** Occurrences (the issue itself counts as one) at which an unsnoozed flake fails signoff. */
  threshold?: number;
  /** An issue carrying this label never escalates. */
  snoozeLabel?: string;
  /** Linked from every filed issue. */
  playbookUrl?: string;
}

export interface BurnInRunner {
  /** For output. */
  name: string;
  match: Matcher | Matcher[];
  ignore?: Matcher | Matcher[];
  /** A string runs once; an array runs each in sequence (for runners with no repeat flag). */
  command: (files: string[], repeats: number) => string | string[];
}

export interface BurnInConfig {
  repeats?: number;
  /** Changed test files beyond this many are listed as skipped, never silently dropped. */
  maxFiles?: number;
  runners: BurnInRunner[];
}

export type TimingRuleId = 'fixed-wait' | 'timeout-raise' | 'retries-raise' | 'skip';

export const TIMING_RULE_IDS: readonly TimingRuleId[] = [
  'fixed-wait',
  'timeout-raise',
  'retries-raise',
  'skip'
];

export interface TimingAllowEntry {
  path: Matcher | Matcher[];
  rule: TimingRuleId;
  pattern?: RegExp;
  /** Why this exemption is justified. Required: allowing is a reviewed decision. */
  reason: string;
}

export interface TimingConfig {
  /** Files the check reads. Default: common test-file and test-config globs. */
  match?: Matcher | Matcher[];
  /** Performance tests: never checked.
   *  Default: ['**\/*.perf.*', '**\/perf/**', '**\/*.bench.*', '**\/bench/**']. */
  perf?: Matcher | Matcher[];
  /** Rules to turn off, by id. */
  disable?: TimingRuleId[];
  /** Reviewed exemptions. */
  allow?: TimingAllowEntry[];
}

export interface ResolvedTiming {
  match: Matcher[];
  perf: Matcher[];
  disable: TimingRuleId[];
  allow: TimingAllowEntry[];
}

export interface ResolvedFlakes {
  threshold: number;
  snoozeLabel: string;
  playbookUrl: string;
}

export interface ResolvedBurnIn {
  repeats: number;
  maxFiles: number;
  runners: BurnInRunner[];
}

export interface MediatedCommand {
  /** A program name, or `npm run <script>`. */
  match: string;
  /** The command the denial tells the agent to use. */
  use: string;
}

export interface ChreodeConfig {
  baseBranch?: string;
  statusContext?: string;
  rules?: RuleConfig[];
  /** Fired, instead of every trigger, by a package.json / package-lock.json that matched no
   *  rule and whose only change is its version. Default [] (a version bump runs nothing). */
  versionBumpTriggers?: string[];
  steps: StepConfig[];
  /** Runs only when the merge of origin/<baseBranch> actually changed the branch. */
  afterMerge?: string;
  stderrAllowlist?: AllowlistEntry[];
  protection?: ProtectionConfig;
  flakes?: FlakesConfig;
  burnIn?: BurnInConfig;
  timing?: TimingConfig;
  mediate?: MediatedCommand[];
}

export interface ResolvedStep extends StepConfig {
  holds: string[];
  supersededBy: string[];
  after: string[];
  policeStderr: boolean;
  timeoutMs: number;
  rerun: boolean;
}

export interface ResolvedConfig {
  baseBranch: string;
  statusContext: string;
  rules: RuleConfig[];
  versionBumpTriggers: string[];
  steps: ResolvedStep[];
  afterMerge: string | null;
  stderrAllowlist: AllowlistEntry[];
  protection: ProtectionConfig;
  flakes: ResolvedFlakes | null;
  burnIn: ResolvedBurnIn | null;
  timing: ResolvedTiming;
  mediate: MediatedCommand[];
}

export const DEFAULT_BASE_BRANCH = 'main';
export const DEFAULT_STATUS_CONTEXT = 'chreode/signoff';
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_FLAKE_THRESHOLD = 3;
export const DEFAULT_SNOOZE_LABEL = 'flake-snoozed';
export const DEFAULT_PLAYBOOK_URL = 'https://github.com/mindlace/chreode/blob/main/docs/flakes.md';
export const DEFAULT_BURN_IN_REPEATS = 5;
export const DEFAULT_BURN_IN_MAX_FILES = 12;
export const DEFAULT_TIMING_MATCH: readonly string[] = [
  '**/*.{spec,test}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}',
  '**/e2e/**',
  '**/tests/**',
  '**/test/**',
  '**/{playwright,vitest,vite,jest}.config.*',
  '**/vitest.workspace.*'
];
export const DEFAULT_TIMING_PERF: readonly string[] = [
  '**/*.perf.*',
  '**/perf/**',
  '**/*.bench.*',
  '**/bench/**'
];

function toMatcherArray(
  v: Matcher | Matcher[] | undefined,
  fallback: readonly string[]
): Matcher[] {
  if (v === undefined) return [...fallback];
  return Array.isArray(v) ? [...v] : [v];
}

export function resolveTiming(config: TimingConfig = {}): ResolvedTiming {
  return {
    match: toMatcherArray(config.match, DEFAULT_TIMING_MATCH),
    perf: toMatcherArray(config.perf, DEFAULT_TIMING_PERF),
    disable: [...(config.disable ?? [])],
    allow: [...(config.allow ?? [])]
  };
}

export function resolveFlakes(config: FlakesConfig): ResolvedFlakes {
  return {
    threshold: config.threshold ?? DEFAULT_FLAKE_THRESHOLD,
    snoozeLabel: config.snoozeLabel ?? DEFAULT_SNOOZE_LABEL,
    playbookUrl: config.playbookUrl ?? DEFAULT_PLAYBOOK_URL
  };
}

/** Identity helper so `chreode.config.ts` gets types. */
export function defineConfig(config: ChreodeConfig): ChreodeConfig {
  return config;
}
