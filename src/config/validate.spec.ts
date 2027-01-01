import { describe, expect, it } from 'vitest';
import { matchesAny } from '../signoff/plan.js';
import { DEFAULT_TIMING_MATCH, DEFAULT_TIMING_PERF, resolveTiming } from './types.js';
import { ConfigError, validateConfig } from './validate.js';

const lint = { label: 'lint', run: 'npm run lint', when: ['lint'] };

function problems(raw: unknown): string[] {
  try {
    validateConfig(raw);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe('validateConfig', () => {
  it('fills defaults for a minimal config', () => {
    const config = validateConfig({ steps: [lint] });
    expect(config).toMatchObject({
      baseBranch: 'main',
      statusContext: 'chreode/signoff',
      rules: [],
      versionBumpTriggers: [],
      afterMerge: null,
      stderrAllowlist: [],
      protection: {},
      flakes: null,
      burnIn: null,
      timing: {
        match: [...DEFAULT_TIMING_MATCH],
        perf: [...DEFAULT_TIMING_PERF],
        disable: [],
        allow: []
      }
    });
    expect(config.steps[0]).toMatchObject({
      label: 'lint',
      supersededBy: [],
      policeStderr: false,
      rerun: true,
      timeoutMs: 600_000
    });
  });

  it('takes rerun: false and rejects a rerun that is not a boolean', () => {
    expect(validateConfig({ steps: [{ ...lint, rerun: false }] }).steps[0]?.rerun).toBe(false);
    expect(problems({ steps: [{ ...lint, rerun: 'no' }] })).toEqual([
      'steps[0].rerun: must be a boolean'
    ]);
  });

  it('rejects unknown keys at every level', () => {
    expect(
      problems({
        stepz: [],
        steps: [{ ...lint, timeout: 5 }],
        rules: [{ match: 'src/**', triggers: [], trigger: 'x' }]
      })
    ).toEqual(
      expect.arrayContaining([
        'config: unknown key "stepz"',
        'steps[0]: unknown key "timeout"',
        'rules[0]: unknown key "trigger"'
      ])
    );
  });

  it('rejects duplicate labels and labels with whitespace', () => {
    expect(problems({ steps: [lint, lint, { ...lint, label: 'my step' }] })).toEqual([
      'steps[1].label: duplicate label "lint"',
      'steps[2].label: must be non-empty with no whitespace'
    ]);
  });

  it('rejects supersededBy naming a missing step or itself', () => {
    expect(
      problems({
        steps: [
          { ...lint, supersededBy: ['nope'] },
          { label: 'fmt', run: 'x', when: ['f'], supersededBy: ['fmt'] }
        ]
      })
    ).toEqual([
      'step "lint": supersededBy names unknown step "nope"',
      'step "fmt": supersededBy names itself'
    ]);
  });

  it('takes after, empty by default, and has no parallel setting', () => {
    const fmt = { label: 'fmt', run: 'x', when: ['f'], after: ['lint'] };
    const config = validateConfig({ steps: [lint, fmt] });
    expect(config.steps.map((s) => s.after)).toEqual([[], ['lint']]);
    expect(problems({ parallel: true, steps: [lint] })).toEqual(['config: unknown key "parallel"']);
  });

  it('rejects an after of the wrong type, of itself, unknown or in a cycle', () => {
    const at = (label: string, after: unknown) => ({ label, run: 'x', when: ['f'], after });
    expect(problems({ steps: [at('a', 'b')] })).toEqual([
      'steps[0].after: must be an array of step labels'
    ]);
    expect(problems({ steps: [at('a', ['a', 'nope'])] })).toEqual([
      'step "a": after names itself',
      'step "a": after names unknown step "nope"'
    ]);
    expect(
      problems({ steps: [at('a', ['b']), at('b', ['c', 'd']), at('c', []), at('d', ['b'])] })
    ).toEqual(['steps: after makes a cycle: b -> d -> b']);
  });

  it('allows a `when` trigger that no rule emits (the unknown-path fallback can fire it)', () => {
    expect(
      problems({
        rules: [{ match: 'src/**', triggers: ['lint'] }],
        steps: [{ ...lint, when: ['orphan'] }]
      })
    ).toEqual([]);
  });

  it('rejects a step that can never run and a malformed run/timeout', () => {
    expect(problems({ steps: [{ label: 'a', run: 3, when: [], timeoutMs: -1 }] })).toEqual([
      'steps[0].run: must be a non-empty string or a function',
      'steps[0].when: must be a non-empty array of trigger names',
      'steps[0].timeoutMs: must be a positive number'
    ]);
  });

  it('keeps versionBumpTriggers and rejects malformed ones', () => {
    expect(validateConfig({ steps: [lint], versionBumpTriggers: ['lint'] })).toMatchObject({
      versionBumpTriggers: ['lint']
    });
    expect(validateConfig({ steps: [lint], versionBumpTriggers: [] })).toMatchObject({
      versionBumpTriggers: []
    });
    const bad = 'config.versionBumpTriggers: must be an array of trigger names ([] runs nothing)';
    expect(problems({ steps: [lint], versionBumpTriggers: 'lint' })).toEqual([bad]);
    expect(problems({ steps: [lint], versionBumpTriggers: [''] })).toEqual([bad]);
  });

  it('rejects malformed rule matchers', () => {
    expect(problems({ rules: [{ match: [], triggers: ['x'] }], steps: [lint] })).toEqual([
      'rules[0].match: must be a glob string, a RegExp, or a non-empty array of them'
    ]);
  });

  it('requires a reason on every stderr allowlist entry', () => {
    expect(
      problems({
        steps: [lint],
        stderrAllowlist: [{ pattern: /x/ }, { pattern: 'x', reason: 'r' }]
      })
    ).toEqual([
      'stderrAllowlist[0].reason: must be a non-empty string',
      'stderrAllowlist[1].pattern: must be a RegExp'
    ]);
  });

  it('rejects a non-object config with a hint', () => {
    expect(problems(undefined)[0]).toContain('export default defineConfig');
  });

  describe('flakes', () => {
    it('`flakes: {}` turns tracking on with the defaults', () => {
      expect(validateConfig({ steps: [lint], flakes: {} }).flakes).toEqual({
        threshold: 3,
        snoozeLabel: 'flake-snoozed',
        playbookUrl: 'https://github.com/mindlace/chreode/blob/main/docs/flakes.md'
      });
    });

    it('keeps overrides', () => {
      const flakes = { threshold: 5, snoozeLabel: 'later', playbookUrl: 'https://x.test/p' };
      expect(validateConfig({ steps: [lint], flakes }).flakes).toEqual(flakes);
    });

    it('rejects bad values and unknown keys', () => {
      expect(
        problems({
          steps: [lint],
          flakes: { threshold: 2.5, snoozeLabel: '', playbookUrl: 7, treshold: 3 }
        })
      ).toEqual([
        'flakes: unknown key "treshold"',
        'flakes.threshold: must be a positive integer',
        'flakes.snoozeLabel: must be a non-empty string',
        'flakes.playbookUrl: must be a non-empty string'
      ]);
      expect(problems({ steps: [lint], flakes: true })).toEqual([
        'config.flakes: must be an object ({} turns flake tracking on with the defaults)'
      ]);
    });
  });

  describe('burnIn', () => {
    const runner = { name: 'unit', match: 'src/**/*.spec.ts', command: () => 'vitest' };

    it('fills repeats and maxFiles', () => {
      const burnIn = validateConfig({ steps: [lint], burnIn: { runners: [runner] } }).burnIn;
      expect(burnIn).toEqual({ repeats: 5, maxFiles: 12, runners: [runner] });
    });

    it('requires a non-empty runners array', () => {
      expect(problems({ steps: [lint], burnIn: { runners: [] } })).toEqual([
        'burnIn.runners: must be a non-empty array'
      ]);
      expect(problems({ steps: [lint], burnIn: {} })).toEqual([
        'burnIn.runners: must be a non-empty array'
      ]);
    });

    it('rejects bad counts, bad runners and unknown keys', () => {
      expect(
        problems({
          steps: [lint],
          burnIn: {
            repeats: 0,
            maxFiles: -1,
            runner: [],
            runners: [{ name: '', match: [], ignore: 5, command: 'vitest', when: [] }, 'x']
          }
        })
      ).toEqual([
        'burnIn: unknown key "runner"',
        'burnIn.repeats: must be a positive integer',
        'burnIn.maxFiles: must be a positive integer',
        'burnIn.runners[0]: unknown key "when"',
        'burnIn.runners[0].name: must be a non-empty string',
        'burnIn.runners[0].match: must be a glob string, a RegExp, or a non-empty array of them',
        'burnIn.runners[0].ignore: must be a glob string, a RegExp, or a non-empty array of them',
        'burnIn.runners[0].command: must be a function (files, repeats) => string | string[]',
        'burnIn.runners[1]: must be an object'
      ]);
    });
  });
});

describe('holds and mediate', () => {
  const HOLDS = 'steps[0].holds: must be an array of resource names (non-empty, no whitespace)';
  const tsc = { match: 'tsc', use: 'npm run typecheck' };

  it('defaults both to empty arrays', () => {
    const config = validateConfig({ steps: [lint] });
    expect(config.mediate).toEqual([]);
    expect(config.steps[0]!.holds).toEqual([]);
  });

  it('accepts holds and mediate as given', () => {
    const mediate = [tsc, { match: 'npm run build', use: 'npx chreode run -- npm run build' }];
    const config = validateConfig({ steps: [{ ...lint, holds: ['port:4173'] }], mediate });
    expect(config.steps[0]!.holds).toEqual(['port:4173']);
    expect(config.mediate).toEqual(mediate);
  });

  it('rejects whitespace, emptiness and the wrong shape in holds', () => {
    for (const holds of [['port 4173'], [''], [4173], 'port:4173']) {
      expect(problems({ steps: [{ ...lint, holds }] })).toEqual([HOLDS]);
    }
  });

  it('rejects an empty use, an empty match and a duplicate match', () => {
    expect(
      problems({
        steps: [lint],
        mediate: [
          { match: 'vitest', use: '' },
          { match: '', use: 'x' }
        ]
      })
    ).toEqual([
      'mediate[0].use: must be a non-empty string',
      'mediate[1].match: must be a non-empty string'
    ]);
    expect(problems({ steps: [lint], mediate: [tsc, { ...tsc, use: 'other' }] })).toEqual([
      'mediate[1].match: duplicate match "tsc"'
    ]);
  });

  it('rejects a mediate of the wrong shape, and unknown keys in an entry', () => {
    expect(problems({ steps: [lint], mediate: tsc })).toEqual(['config.mediate: must be an array']);
    expect(problems({ steps: [lint], mediate: ['tsc', { ...tsc, usee: 'x' }] })).toEqual([
      'mediate[0]: must be an object',
      'mediate[1]: unknown key "usee"'
    ]);
  });
});

describe('timing', () => {
  it('resolves a block, wrapping single matchers', () => {
    const allow = { path: 'e2e/**', rule: 'skip', reason: 'tracked in #12' };
    expect(
      validateConfig({
        steps: [lint],
        timing: { match: 'e2e/**', disable: ['skip'], allow: [allow] }
      }).timing
    ).toEqual({
      match: ['e2e/**'],
      perf: [...DEFAULT_TIMING_PERF],
      disable: ['skip'],
      allow: [allow]
    });
  });

  it('reports every problem in the block', () => {
    expect(
      problems({
        steps: [lint],
        timing: {
          match: [],
          perf: 3,
          disable: ['fixed-wait', 'sleep'],
          allow: [
            { path: 'e2e/**', rule: 'skip', reason: '' },
            { path: [], rule: 'nope', pattern: 'x', reason: 'r', why: 1 },
            'e2e/**'
          ],
          strict: true
        }
      })
    ).toEqual([
      'timing: unknown key "strict"',
      'timing.match: must be a glob string, a RegExp, or a non-empty array of them',
      'timing.perf: must be a glob string, a RegExp, or a non-empty array of them',
      'timing.disable[1]: must be one of fixed-wait, timeout-raise, retries-raise, skip',
      'timing.allow[0].reason: must be a non-empty string',
      'timing.allow[1]: unknown key "why"',
      'timing.allow[1].path: must be a glob string, a RegExp, or a non-empty array of them',
      'timing.allow[1].rule: must be one of fixed-wait, timeout-raise, retries-raise, skip',
      'timing.allow[1].pattern: must be a RegExp',
      'timing.allow[2]: must be an object'
    ]);
    expect(problems({ steps: [lint], timing: [] })).toEqual(['config.timing: must be an object']);
    expect(problems({ steps: [lint], timing: { disable: 'skip', allow: {} } })).toEqual([
      'timing.disable: must be an array of rule ids',
      'timing.allow: must be an array'
    ]);
  });

  it('resolveTiming defaults', () => {
    const { match, perf } = resolveTiming();
    for (const p of [
      'e2e/a.spec.ts',
      'src/x.test.tsx',
      'playwright.config.ts',
      'apps/web/vitest.config.mts',
      'test/support/x.ts'
    ]) {
      expect(matchesAny(p, match), p).toBe(true);
    }
    for (const p of ['src/x.ts', 'playwright.bench.config.ts']) {
      expect(matchesAny(p, match), p).toBe(false);
    }
    for (const p of [
      'src/map.perf.svelte.spec.ts',
      'e2e/perf/load.spec.ts',
      'e2e/x.bench.spec.ts',
      'e2e/bench/run.spec.ts'
    ]) {
      expect(matchesAny(p, perf), p).toBe(true);
    }
  });
});
