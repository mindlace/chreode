import {
  DEFAULT_BASE_BRANCH,
  DEFAULT_BURN_IN_MAX_FILES,
  DEFAULT_BURN_IN_REPEATS,
  DEFAULT_STATUS_CONTEXT,
  DEFAULT_TIMEOUT_MS,
  resolveFlakes,
  resolveTiming,
  TIMING_RULE_IDS,
  type AllowlistEntry,
  type BurnInRunner,
  type FlakesConfig,
  type ProtectionConfig,
  type ResolvedBurnIn,
  type ResolvedConfig,
  type ResolvedFlakes,
  type MediatedCommand,
  type ResolvedStep,
  type ResolvedTiming,
  type RuleConfig,
  type StepConfig,
  type TimingAllowEntry,
  type TimingConfig,
  type TimingRuleId
} from './types.js';

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid chreode config:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const TOP_KEYS = new Set([
  'baseBranch',
  'statusContext',
  'rules',
  'versionBumpTriggers',
  'steps',
  'afterMerge',
  'stderrAllowlist',
  'protection',
  'flakes',
  'burnIn',
  'timing',
  'mediate'
]);
const RULE_KEYS = new Set(['match', 'triggers']);
const STEP_KEYS = new Set([
  'label',
  'run',
  'when',
  'if',
  'supersededBy',
  'after',
  'policeStderr',
  'timeoutMs',
  'holds',
  'rerun'
]);
const MEDIATE_KEYS = new Set(['match', 'use']);
const ALLOW_KEYS = new Set(['pattern', 'reason']);
const PROTECTION_KEYS = new Set(['branch', 'repo']);
const FLAKES_KEYS = new Set(['threshold', 'snoozeLabel', 'playbookUrl']);
const BURN_IN_KEYS = new Set(['repeats', 'maxFiles', 'runners']);
const RUNNER_KEYS = new Set(['name', 'match', 'ignore', 'command']);
const TIMING_KEYS = new Set(['match', 'perf', 'disable', 'allow']);
const TIMING_ALLOW_KEYS = new Set(['path', 'rule', 'pattern', 'reason']);
const RULE_ID_PROBLEM = `must be one of ${TIMING_RULE_IDS.join(', ')}`;
const MATCHER_PROBLEM = 'must be a glob string, a RegExp, or a non-empty array of them';

/** Cross-realm safe: a config evaluated by jiti may not share this realm's RegExp. */
export function isRegExp(v: unknown): v is RegExp {
  return Object.prototype.toString.call(v) === '[object RegExp]';
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !isRegExp(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isNonEmptyString);
}

function isMatcher(v: unknown): boolean {
  return isNonEmptyString(v) || isRegExp(v);
}

function isMatcherList(v: unknown): boolean {
  return Array.isArray(v) ? v.length > 0 && v.every(isMatcher) : isMatcher(v);
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function unknownKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  where: string,
  problems: string[]
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) problems.push(`${where}: unknown key "${key}"`);
  }
}

function validateRules(raw: unknown, problems: string[]): RuleConfig[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('config.rules: must be an array');
    return [];
  }
  raw.forEach((rule: unknown, i) => {
    const where = `rules[${i}]`;
    if (!isRecord(rule)) {
      problems.push(`${where}: must be an object`);
      return;
    }
    unknownKeys(rule, RULE_KEYS, where, problems);
    if (!isMatcherList(rule.match)) problems.push(`${where}.match: ${MATCHER_PROBLEM}`);
    if (!Array.isArray(rule.triggers) || !rule.triggers.every(isNonEmptyString)) {
      problems.push(
        `${where}.triggers: must be an array of trigger names ([] means "matched, run nothing")`
      );
    }
  });
  return raw as RuleConfig[];
}

function validateVersionBumpTriggers(raw: unknown, problems: string[]): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every(isNonEmptyString)) {
    problems.push(
      'config.versionBumpTriggers: must be an array of trigger names ([] runs nothing)'
    );
    return [];
  }
  return raw;
}

function validateSteps(raw: unknown, problems: string[]): ResolvedStep[] {
  if (!Array.isArray(raw)) {
    problems.push('config.steps: must be an array');
    return [];
  }
  const labels = new Set<string>();
  const out: ResolvedStep[] = [];
  raw.forEach((step: unknown, i) => {
    const where = `steps[${i}]`;
    if (!isRecord(step)) {
      problems.push(`${where}: must be an object`);
      return;
    }
    unknownKeys(step, STEP_KEYS, where, problems);
    const label = step.label;
    if (typeof label !== 'string' || !/^\S+$/.test(label)) {
      problems.push(`${where}.label: must be non-empty with no whitespace`);
    } else if (labels.has(label)) {
      problems.push(`${where}.label: duplicate label "${label}"`);
    } else {
      labels.add(label);
    }
    if (!isNonEmptyString(step.run) && typeof step.run !== 'function') {
      problems.push(`${where}.run: must be a non-empty string or a function`);
    }
    if (!isStringArray(step.when) || step.when.length === 0) {
      problems.push(`${where}.when: must be a non-empty array of trigger names`);
    }
    if (step.if !== undefined && typeof step.if !== 'function') {
      problems.push(`${where}.if: must be a function`);
    }
    if (step.supersededBy !== undefined && !isStringArray(step.supersededBy)) {
      problems.push(`${where}.supersededBy: must be an array of step labels`);
    }
    if (step.after !== undefined && !isStringArray(step.after)) {
      problems.push(`${where}.after: must be an array of step labels`);
    }
    if (step.policeStderr !== undefined && typeof step.policeStderr !== 'boolean') {
      problems.push(`${where}.policeStderr: must be a boolean`);
    }
    if (
      step.holds !== undefined &&
      !(
        Array.isArray(step.holds) &&
        step.holds.every((h) => typeof h === 'string' && /^\S+$/.test(h))
      )
    ) {
      problems.push(
        `${where}.holds: must be an array of resource names (non-empty, no whitespace)`
      );
    }
    if (step.rerun !== undefined && typeof step.rerun !== 'boolean') {
      problems.push(`${where}.rerun: must be a boolean`);
    }
    const t = step.timeoutMs;
    if (t !== undefined && (typeof t !== 'number' || !Number.isFinite(t) || t <= 0)) {
      problems.push(`${where}.timeoutMs: must be a positive number`);
    }
    out.push({
      ...(step as unknown as StepConfig),
      supersededBy: isStringArray(step.supersededBy) ? step.supersededBy : [],
      after: isStringArray(step.after) ? step.after : [],
      policeStderr: step.policeStderr === true,
      rerun: step.rerun !== false,
      holds:
        isStringArray(step.holds) && step.holds.every((h) => /^\S+$/.test(h)) ? step.holds : [],
      timeoutMs: typeof t === 'number' && t > 0 ? t : DEFAULT_TIMEOUT_MS
    });
  });
  for (const step of out) {
    for (const field of ['supersededBy', 'after'] as const) {
      for (const target of step[field]) {
        if (target === step.label) {
          problems.push(`step "${step.label}": ${field} names itself`);
        } else if (!labels.has(target)) {
          problems.push(`step "${step.label}": ${field} names unknown step "${target}"`);
        }
      }
    }
  }
  const cycle = afterCycle(out);
  if (cycle !== null) problems.push(`steps: after makes a cycle: ${cycle.join(' -> ')}`);
  return out;
}

/** The labels of one cycle in `after`, its first label repeated at the end; null without one.
 *  A step that names itself is reported on its own. */
function afterCycle(steps: readonly ResolvedStep[]): string[] | null {
  const byLabel = new Map(steps.map((step) => [step.label, step]));
  const clear = new Set<string>();
  const walk = (label: string, trail: readonly string[]): string[] | null => {
    const at = trail.indexOf(label);
    if (at >= 0) return [...trail.slice(at), label];
    if (clear.has(label)) return null;
    for (const next of byLabel.get(label)?.after ?? []) {
      const found = next === label ? null : walk(next, [...trail, label]);
      if (found !== null) return found;
    }
    clear.add(label);
    return null;
  };
  for (const { label } of steps) {
    const found = walk(label, []);
    if (found !== null) return found;
  }
  return null;
}

function validateAllowlist(raw: unknown, problems: string[]): AllowlistEntry[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('config.stderrAllowlist: must be an array');
    return [];
  }
  raw.forEach((entry: unknown, i) => {
    const where = `stderrAllowlist[${i}]`;
    if (!isRecord(entry)) {
      problems.push(`${where}: must be an object`);
      return;
    }
    unknownKeys(entry, ALLOW_KEYS, where, problems);
    if (!isRegExp(entry.pattern)) problems.push(`${where}.pattern: must be a RegExp`);
    if (!isNonEmptyString(entry.reason))
      problems.push(`${where}.reason: must be a non-empty string`);
  });
  return raw as AllowlistEntry[];
}

function validateProtection(raw: unknown, problems: string[]): ProtectionConfig {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    problems.push('config.protection: must be an object');
    return {};
  }
  unknownKeys(raw, PROTECTION_KEYS, 'protection', problems);
  for (const key of ['branch', 'repo'] as const) {
    if (raw[key] !== undefined && !isRecord(raw[key])) {
      problems.push(`protection.${key}: must be an object`);
    }
  }
  return raw as ProtectionConfig;
}

function validateFlakes(raw: unknown, problems: string[]): ResolvedFlakes | null {
  if (raw === undefined) return null;
  if (!isRecord(raw)) {
    problems.push(
      'config.flakes: must be an object ({} turns flake tracking on with the defaults)'
    );
    return null;
  }
  unknownKeys(raw, FLAKES_KEYS, 'flakes', problems);
  if (raw.threshold !== undefined && !isPositiveInteger(raw.threshold)) {
    problems.push('flakes.threshold: must be a positive integer');
  }
  for (const key of ['snoozeLabel', 'playbookUrl'] as const) {
    if (raw[key] !== undefined && !isNonEmptyString(raw[key])) {
      problems.push(`flakes.${key}: must be a non-empty string`);
    }
  }
  return resolveFlakes(raw as FlakesConfig);
}

function validateBurnIn(raw: unknown, problems: string[]): ResolvedBurnIn | null {
  if (raw === undefined) return null;
  if (!isRecord(raw)) {
    problems.push('config.burnIn: must be an object');
    return null;
  }
  unknownKeys(raw, BURN_IN_KEYS, 'burnIn', problems);
  for (const key of ['repeats', 'maxFiles'] as const) {
    if (raw[key] !== undefined && !isPositiveInteger(raw[key])) {
      problems.push(`burnIn.${key}: must be a positive integer`);
    }
  }
  const runners = raw.runners;
  if (!Array.isArray(runners) || runners.length === 0) {
    problems.push('burnIn.runners: must be a non-empty array');
  } else {
    runners.forEach((runner: unknown, i) => {
      const where = `burnIn.runners[${i}]`;
      if (!isRecord(runner)) {
        problems.push(`${where}: must be an object`);
        return;
      }
      unknownKeys(runner, RUNNER_KEYS, where, problems);
      if (!isNonEmptyString(runner.name))
        problems.push(`${where}.name: must be a non-empty string`);
      if (!isMatcherList(runner.match)) problems.push(`${where}.match: ${MATCHER_PROBLEM}`);
      if (runner.ignore !== undefined && !isMatcherList(runner.ignore)) {
        problems.push(`${where}.ignore: ${MATCHER_PROBLEM}`);
      }
      if (typeof runner.command !== 'function') {
        problems.push(`${where}.command: must be a function (files, repeats) => string | string[]`);
      }
    });
  }
  return {
    repeats: (raw.repeats as number | undefined) ?? DEFAULT_BURN_IN_REPEATS,
    maxFiles: (raw.maxFiles as number | undefined) ?? DEFAULT_BURN_IN_MAX_FILES,
    runners: Array.isArray(runners) ? (runners as BurnInRunner[]) : []
  };
}

function isTimingRuleId(v: unknown): v is TimingRuleId {
  return TIMING_RULE_IDS.includes(v as TimingRuleId);
}

function validateTiming(raw: unknown, problems: string[]): ResolvedTiming {
  if (raw === undefined) return resolveTiming();
  if (!isRecord(raw)) {
    problems.push('config.timing: must be an object');
    return resolveTiming();
  }
  unknownKeys(raw, TIMING_KEYS, 'timing', problems);
  for (const key of ['match', 'perf'] as const) {
    if (raw[key] !== undefined && !isMatcherList(raw[key])) {
      problems.push(`timing.${key}: ${MATCHER_PROBLEM}`);
    }
  }
  let disable: TimingRuleId[] = [];
  if (raw.disable !== undefined) {
    if (!Array.isArray(raw.disable)) {
      problems.push('timing.disable: must be an array of rule ids');
    } else {
      raw.disable.forEach((id: unknown, i) => {
        if (!isTimingRuleId(id)) problems.push(`timing.disable[${i}]: ${RULE_ID_PROBLEM}`);
      });
      disable = raw.disable.filter(isTimingRuleId);
    }
  }
  let allow: TimingAllowEntry[] = [];
  if (raw.allow !== undefined) {
    if (!Array.isArray(raw.allow)) {
      problems.push('timing.allow: must be an array');
    } else {
      raw.allow.forEach((entry: unknown, i) => {
        const where = `timing.allow[${i}]`;
        if (!isRecord(entry)) {
          problems.push(`${where}: must be an object`);
          return;
        }
        unknownKeys(entry, TIMING_ALLOW_KEYS, where, problems);
        if (!isMatcherList(entry.path)) problems.push(`${where}.path: ${MATCHER_PROBLEM}`);
        if (!isTimingRuleId(entry.rule)) problems.push(`${where}.rule: ${RULE_ID_PROBLEM}`);
        if (entry.pattern !== undefined && !isRegExp(entry.pattern)) {
          problems.push(`${where}.pattern: must be a RegExp`);
        }
        if (!isNonEmptyString(entry.reason)) {
          problems.push(`${where}.reason: must be a non-empty string`);
        }
      });
      allow = raw.allow.filter(isRecord) as unknown as TimingAllowEntry[];
    }
  }
  return resolveTiming({ ...(raw as TimingConfig), disable, allow });
}

function validateMediate(raw: unknown, problems: string[]): MediatedCommand[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('config.mediate: must be an array');
    return [];
  }
  const seen = new Set<string>();
  raw.forEach((entry: unknown, i) => {
    const where = `mediate[${i}]`;
    if (!isRecord(entry)) {
      problems.push(`${where}: must be an object`);
      return;
    }
    unknownKeys(entry, MEDIATE_KEYS, where, problems);
    if (!isNonEmptyString(entry.match)) {
      problems.push(`${where}.match: must be a non-empty string`);
    } else if (seen.has(entry.match)) {
      problems.push(`${where}.match: duplicate match "${entry.match}"`);
    } else {
      seen.add(entry.match);
    }
    if (!isNonEmptyString(entry.use)) problems.push(`${where}.use: must be a non-empty string`);
  });
  return raw as MediatedCommand[];
}

export function validateConfig(raw: unknown): ResolvedConfig {
  if (!isRecord(raw)) {
    throw new ConfigError([
      'config must be an object (does chreode.config.ts `export default defineConfig({ ... })`?)'
    ]);
  }
  const problems: string[] = [];
  unknownKeys(raw, TOP_KEYS, 'config', problems);
  for (const key of ['baseBranch', 'statusContext', 'afterMerge'] as const) {
    if (raw[key] !== undefined && !isNonEmptyString(raw[key])) {
      problems.push(`config.${key}: must be a non-empty string`);
    }
  }
  const rules = validateRules(raw.rules, problems);
  const versionBumpTriggers = validateVersionBumpTriggers(raw.versionBumpTriggers, problems);
  const steps = validateSteps(raw.steps, problems);
  const stderrAllowlist = validateAllowlist(raw.stderrAllowlist, problems);
  const protection = validateProtection(raw.protection, problems);
  const flakes = validateFlakes(raw.flakes, problems);
  const burnIn = validateBurnIn(raw.burnIn, problems);
  const timing = validateTiming(raw.timing, problems);
  const mediate = validateMediate(raw.mediate, problems);
  if (problems.length > 0) throw new ConfigError(problems);
  return {
    baseBranch: (raw.baseBranch as string | undefined) ?? DEFAULT_BASE_BRANCH,
    statusContext: (raw.statusContext as string | undefined) ?? DEFAULT_STATUS_CONTEXT,
    rules,
    versionBumpTriggers,
    steps,
    afterMerge: (raw.afterMerge as string | undefined) ?? null,
    stderrAllowlist,
    protection,
    flakes,
    burnIn,
    timing,
    mediate
  };
}
