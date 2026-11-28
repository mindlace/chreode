import { describe, expect, it, vi } from 'vitest';
import type { analyseScript } from '../hook/index.js';
import type { InstallDeps } from './deps.js';
import { memoryInstall } from './memory.js';
import { wrapScriptsCommand } from './wrap-scripts.js';

const analyse: typeof analyseScript = (body) => {
  if (body.startsWith('chreode ')) return { kind: 'clear' };
  if (body.includes('$(')) return { kind: 'unanalysable' };
  if (body.includes('tsc')) return { kind: 'mediated', match: 'tsc', simple: !body.includes('&&') };
  return { kind: 'clear' };
};
const setup = (pkg: string | null, extra: Partial<InstallDeps> = {}) =>
  memoryInstall(pkg === null ? {} : { 'package.json': pkg }, {
    loadMediate: async () => [{ match: 'tsc', use: 'npm run typecheck' }],
    analyse,
    ...extra
  });

const PKG = '/repo/package.json';
const WRAPPED = 'chreode run --label typecheck -- tsc';
const ONE = '{\n  "scripts": {\n    "typecheck": "tsc"\n  }\n}\n';

describe('wrapScriptsCommand', () => {
  it('wraps in place, keeping tab indentation, the other keys and the final newline', async () => {
    const m = setup(
      '{\n\t"name": "x",\n\t"scripts": {\n\t\t"typecheck": "tsc",\n\t\t"lint": "eslint ."\n\t},\n\t"version": "1.0.0"\n}\n'
    );
    expect(await wrapScriptsCommand({}, null, m.deps)).toBe(0);
    expect(m.files.get(PKG)).toBe(
      `{\n\t"name": "x",\n\t"scripts": {\n\t\t"typecheck": "${WRAPPED}",\n\t\t"lint": "eslint ."\n\t},\n\t"version": "1.0.0"\n}\n`
    );
    expect(m.lines).toEqual([
      `[chreode] wrapped typecheck: ${WRAPPED}`,
      '[chreode] package.json: 1 script wrapped'
    ]);
  });

  it('keeps four-space indentation and the absence of a final newline', async () => {
    const m = setup('{\n    "scripts": {\n        "typecheck": "tsc"\n    }\n}');
    await wrapScriptsCommand({}, null, m.deps);
    expect(m.files.get(PKG)).toBe(
      `{\n    "scripts": {\n        "typecheck": "${WRAPPED}"\n    }\n}`
    );
  });

  it('writes two-space indentation when the file has no second line', async () => {
    const m = setup('{"scripts":{"typecheck":"tsc"}}');
    expect(await wrapScriptsCommand({}, null, m.deps)).toBe(0);
    expect(m.files.get(PKG)).toBe(`{\n  "scripts": {\n    "typecheck": "${WRAPPED}"\n  }\n}`);
  });

  it('prints changes and skips together, in script order', async () => {
    const scripts = {
      build: 'tsc && cp a b',
      typecheck: 'tsc',
      prepare: 'tsc -p .',
      gen: 'echo $(tsc)',
      lint: 'eslint .',
      check: 'tsc --noEmit'
    };
    const m = setup(JSON.stringify({ scripts }, null, 2));
    await wrapScriptsCommand({}, null, m.deps);
    expect(m.lines).toEqual([
      '[chreode] left build alone: it runs `tsc` as part of a longer command. Give `tsc` a script of its own.',
      `[chreode] wrapped typecheck: ${WRAPPED}`,
      '[chreode] left prepare alone: it runs `tsc`, and npm runs this script by itself during install or publish.',
      '[chreode] left gen alone: its command could not be analysed.',
      '[chreode] wrapped check: chreode run --label check -- tsc --noEmit',
      '[chreode] package.json: 2 scripts wrapped'
    ]);
  });

  it('--check writes nothing and returns 1 when a script would change', async () => {
    const m = setup(ONE);
    expect(await wrapScriptsCommand({ check: true }, null, m.deps)).toBe(1);
    expect(m.writes).toEqual([]);
    expect(m.lines).toEqual([
      `[chreode] would wrap typecheck: ${WRAPPED}`,
      '[chreode] package.json: 1 script would be wrapped'
    ]);
  });

  it('--check returns 0 when nothing would change', async () => {
    const m = setup('{\n  "scripts": {\n    "lint": "eslint ."\n  }\n}\n');
    expect(await wrapScriptsCommand({ check: true }, null, m.deps)).toBe(0);
    expect(m.lines).toEqual(['[chreode] package.json: nothing to wrap']);
    expect(m.writes).toEqual([]);
  });

  it('--dry-run prints what it would do, writes nothing and returns 0', async () => {
    const m = setup(ONE);
    expect(await wrapScriptsCommand({ dryRun: true }, null, m.deps)).toBe(0);
    expect(m.writes).toEqual([]);
    expect(m.lines).toEqual([
      `[chreode] would wrap typecheck: ${WRAPPED}`,
      '[chreode] package.json: 1 script would be wrapped'
    ]);
  });

  it('treats a missing scripts object as empty and does not write', async () => {
    const m = setup('{}');
    expect(await wrapScriptsCommand({}, null, m.deps)).toBe(0);
    expect(m.lines).toEqual(['[chreode] package.json: nothing to wrap']);
    expect(m.writes).toEqual([]);
  });

  it.each([
    ['a missing file', null],
    ['a file that does not parse', '{ "scripts": ']
  ])('returns 1 and says why for %s', async (_case, text) => {
    const m = setup(text);
    expect(await wrapScriptsCommand({}, null, m.deps)).toBe(1);
    expect(m.lines.join('\n')).toMatch(/^\[chreode\] .*package\.json/);
    expect(m.writes).toEqual([]);
  });

  it('returns 1 when the config does not load, and passes --config to the loader', async () => {
    const loadMediate = vi.fn(async () => {
      throw new Error('bad config');
    });
    const m = setup(ONE, { loadMediate });
    expect(await wrapScriptsCommand({ config: 'c.ts' }, null, m.deps)).toBe(1);
    expect(loadMediate).toHaveBeenCalledWith('c.ts');
    expect(m.lines.join('\n')).toMatch(/^\[chreode\] .*bad config/);
    expect(m.writes).toEqual([]);
  });
});

describe('wrapScriptsCommand: indentation and line endings', () => {
  it('writes two spaces when the second line is not indented', async () => {
    const m = setup('{\n"scripts": {\n"typecheck": "tsc"\n}\n}\n');
    expect(await wrapScriptsCommand({}, null, m.deps)).toBe(0);
    expect(m.files.get(PKG)).toBe(ONE.replace('"tsc"', `"${WRAPPED}"`));
  });

  it('writes only the first ten characters of a longer indentation', async () => {
    const pad = ' '.repeat(12);
    const m = setup(`{\n${pad}"scripts": {\n${pad}${pad}"typecheck": "tsc"\n${pad}}\n}\n`);
    await wrapScriptsCommand({}, null, m.deps);
    const ten = ' '.repeat(10);
    expect(m.files.get(PKG)).toBe(
      `{\n${ten}"scripts": {\n${ten}${ten}"typecheck": "${WRAPPED}"\n${ten}}\n}\n`
    );
  });

  it('keeps carriage-return line endings on every line, the final one included', async () => {
    const m = setup(ONE.replace(/\n/g, '\r\n'));
    expect(await wrapScriptsCommand({}, null, m.deps)).toBe(0);
    expect(m.files.get(PKG)).toBe(ONE.replace('"tsc"', `"${WRAPPED}"`).replace(/\n/g, '\r\n'));
  });

  it('keeps carriage-return line endings without a final newline', async () => {
    const m = setup(ONE.trimEnd().replace(/\n/g, '\r\n'));
    await wrapScriptsCommand({}, null, m.deps);
    expect(m.files.get(PKG)).toBe(
      ONE.trimEnd().replace('"tsc"', `"${WRAPPED}"`).replace(/\n/g, '\r\n')
    );
  });
});

describe('wrapScriptsCommand: wrong shapes', () => {
  it.each([
    ['an array', '[]'],
    ['null', 'null'],
    ['a string', '"x"'],
    ['a scripts array', '{"scripts": []}'],
    ['a scripts string', '{"scripts": "tsc"}'],
    ['a scripts null', '{"scripts": null}']
  ])('returns 1 and writes nothing for %s, whatever the flags', async (_case, text) => {
    for (const flags of [{}, { check: true }, { dryRun: true }]) {
      const m = setup(text);
      expect(await wrapScriptsCommand(flags, null, m.deps)).toBe(1);
      expect(m.writes).toEqual([]);
      expect(m.lines).toHaveLength(1);
      expect(m.lines[0]).toMatch(/^\[chreode\] .*package\.json/);
    }
  });
});

describe('wrapScriptsCommand: errors from the plan', () => {
  it('rejects when readFile rejects, logging and writing nothing', async () => {
    const m = setup(ONE, {
      readFile: async () => {
        throw new Error(`EACCES: ${PKG}`);
      }
    });
    await expect(wrapScriptsCommand({}, null, m.deps)).rejects.toThrow(`EACCES: ${PKG}`);
    expect(m.lines).toEqual([]);
    expect(m.writes).toEqual([]);
  });

  it('rejects with an error thrown by analyse, without blaming the config or writing', async () => {
    const m = setup(ONE, {
      analyse: () => {
        throw new Error('analyse broke');
      }
    });
    await expect(wrapScriptsCommand({}, null, m.deps)).rejects.toThrow('analyse broke');
    expect(m.lines.join('\n')).not.toMatch(/config/);
    expect(m.writes).toEqual([]);
  });
});
