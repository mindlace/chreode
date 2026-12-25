import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatFindings, parseFindings } from './findings.js';
import { commandWords, packageKey } from './recorder.js';
import { startRecording } from './recording.js';

describe('packageKey', () => {
  it.each([
    ['/r/node_modules/a/index.js', 'node_modules/a'],
    ['/r/node_modules/@s/p/x/y.d.ts', 'node_modules/@s/p'],
    ['/r/node_modules/a/node_modules/b/x.js', 'node_modules/a/node_modules/b'],
    ['/r/node_modules/.bin/a', null],
    ['/r/node_modules/.cache/x', null],
    ['/r/node_modules/@s', null],
    ['/r/node_modules', null],
    ['/r/src/a.ts', null],
    ['/r2/node_modules/a/index.js', null]
  ])('%s is in %s', (path, key) => {
    expect(packageKey('/r', path)).toBe(key);
  });
});

describe('commandWords', () => {
  it('splits on quotes, operators and expansions', () => {
    expect(commandWords(`A=1 npx "tool" -x && (b|c;d) $(e)`)).toEqual([
      'A',
      '1',
      'npx',
      'tool',
      '-x',
      'b',
      'c',
      'd',
      'e'
    ]);
  });
});

describe('startRecording', () => {
  let repo: string;
  const warnings: string[] = [];
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  const PACKAGES = ['cjs', 'esm', 'data', 'runner', 'compiled', 'unused'];

  beforeEach(() => {
    warnings.length = 0;
    repo = mkdtempSync(join(tmpdir(), 'chreode rec-'));
    write('chreode.deps.json', formatFindings({}));
    write(
      'package-lock.json',
      JSON.stringify({
        packages: {
          '': { devDependencies: Object.fromEntries(PACKAGES.map((n) => [n, '1'])) },
          ...Object.fromEntries(PACKAGES.map((n) => [`node_modules/${n}`, {}]))
        }
      })
    );
    write('node_modules/cjs/package.json', '{"main":"i.js"}');
    write('node_modules/cjs/i.js', '');
    write('node_modules/esm/package.json', '{"type":"module","exports":"./i.js"}');
    write('node_modules/esm/i.js', '');
    write('node_modules/data/types.d.ts', '');
    write('node_modules/runner/cli.js', 'require(require("node:path").resolve(process.argv[2]));');
    write('node_modules/compiled/bin', '#!/bin/sh\nexit 0\n');
    chmodSync(join(repo, 'node_modules/compiled/bin'), 0o755);
    mkdirSync(join(repo, 'node_modules/.bin'));
    symlinkSync('../compiled/bin', join(repo, 'node_modules/.bin/compiled'));
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  /** Run `command` as a recorded step and return what it adds. */
  function record(command: string, extra: NodeJS.ProcessEnv = {}) {
    const recording = startRecording(repo, (m) => warnings.push(m))!;
    try {
      const env = { ...process.env, NODE_OPTIONS: '', ...extra };
      const r = spawnSync('sh', ['-c', command], {
        cwd: repo,
        env: { ...env, ...recording.env('s', env.NODE_OPTIONS) },
        encoding: 'utf8'
      });
      const result = recording.result([{ label: 's', command }]);
      return { status: r.status, stderr: r.stderr, stdout: r.stdout, result };
    } finally {
      recording.close();
    }
  }
  const script = (body: string) => {
    write('script.cjs', body);
    return 'node script.cjs';
  };
  const names = (command: string) => {
    const { result, status, stderr } = record(command);
    expect(stderr).toBe('');
    expect(status).toBe(0);
    return result?.added.s;
  };

  it('sees require and import', () => {
    expect(names(script('require("cjs"); import("esm");'))).toEqual(['cjs', 'esm']);
  });

  it.each([
    'fs.readFileSync(f)',
    'fs.readFile(f, () => {})',
    'fs.promises.readFile(f)',
    'require("node:fs/promises").open(f).then((h) => h.close())',
    'fs.closeSync(fs.openSync(f))',
    'fs.createReadStream(f).resume()',
    'require("node:util").promisify(fs.readFile)(f)'
  ])('sees a plain read: %s', (read) => {
    expect(
      names(
        script(`const fs = require("node:fs"); const f = "node_modules/data/types.d.ts"; ${read}`)
      )
    ).toEqual(['data']);
  });

  it('sees an ES module that imports fs functions by name', () => {
    write(
      'script.mjs',
      'import { readFileSync } from "node:fs"; readFileSync("node_modules/data/types.d.ts");'
    );
    expect(names('node script.mjs')).toEqual(['data']);
  });

  it('follows child processes and worker threads', () => {
    write('child.cjs', 'require("cjs");');
    write('worker.cjs', 'require("esm");');
    expect(
      names(
        script(
          'require("node:child_process").fork("child.cjs"); new (require("node:worker_threads").Worker)("./worker.cjs");'
        )
      )
    ).toEqual(['cjs', 'esm']);
  });

  it.each([
    ['named by the step', 'node_modules/.bin/compiled'],
    ['found on the PATH', 'PATH=node_modules/.bin:$PATH compiled'],
    ['started by a program', 'spawnSync("node_modules/.bin/compiled")'],
    ['started through a shell', 'execSync("PATH=node_modules/.bin:$PATH compiled")']
  ])('counts a compiled program as its package: %s', (_name, how) => {
    const command = how.includes('(') ? script(`require("node:child_process").${how}`) : how;
    expect(names(command)).toEqual(['compiled']);
  });

  it('keeps the NODE_OPTIONS the step had', () => {
    const r = record('node -p process.execArgv.length+process.env.NODE_OPTIONS', {
      NODE_OPTIONS: '--no-deprecation'
    });
    expect(r.stdout).toContain('--no-deprecation --import=');
  });

  it('a step that opens nothing is recorded as using nothing', () => {
    expect(names('true')).toEqual([]);
    expect(names(script(''))).toEqual([]);
  });

  it('marks a step whose child Node process lost the recorder', () => {
    write('child.cjs', '');
    const { result } = record(
      script(
        'require("node:child_process").spawnSync("node", ["child.cjs"], { env: { PATH: process.env.PATH } })'
      )
    );
    expect(result?.added.s).toEqual(['*']);
    expect(result?.gaps.s).toEqual(['node started without NODE_OPTIONS']);
  });

  it('ignores a child started outside the repo and told of nothing in it', () => {
    const { result } = record(
      script(
        'require("node:child_process").spawnSync("node", ["-e", "0"], { cwd: require("node:os").tmpdir(), env: { PATH: process.env.PATH } })'
      )
    );
    expect(result).toMatchObject({ added: { s: [] }, gaps: {} });
  });

  it("a package's own helper started that way counts as the package", () => {
    const { result } = record(
      script(
        'require("node:child_process").spawnSync("node", [require("node:path").resolve("node_modules/cjs/i.js")], { env: { PATH: process.env.PATH } })'
      )
    );
    expect(result).toMatchObject({ added: { s: ['cjs'] }, gaps: {} });
  });

  it('marks a step that names a runtime the recorder cannot enter', () => {
    const { result } = record('true || bun test');
    expect(result).toMatchObject({ added: { s: ['*'] }, gaps: { s: ['bun'] } });
  });

  it('adds to what the file holds, and reports nothing when nothing is new', () => {
    write('chreode.deps.json', formatFindings({ s: ['unused'], other: [] }));
    const first = record(script('require("cjs")')).result!;
    expect(first.added).toEqual({ s: ['cjs'] });
    expect(parseFindings(first.text)).toEqual({ s: ['cjs', 'unused'], other: [] });
    write('chreode.deps.json', first.text);
    expect(record(script('require("cjs")')).result).toBeNull();
  });

  it('is off without a findings file, and says why when the lockfile is unusable', () => {
    rmSync(join(repo, 'package-lock.json'));
    expect(startRecording(repo, (m) => warnings.push(m))).toBeNull();
    expect(warnings).toEqual([
      '[chreode] not recording the packages steps use: there is no package-lock.json'
    ]);
    rmSync(join(repo, 'chreode.deps.json'));
    expect(startRecording(repo, (m) => warnings.push(m))).toBeNull();
    expect(warnings).toHaveLength(1);
  });

  it.each(['v24.1.0', 'v24.2.0'])('is off on Node %s, whose module hooks crash npm', (version) => {
    expect(startRecording(repo, (m) => warnings.push(m), version)).toBeNull();
    expect(warnings).toEqual([expect.stringContaining(`Node ${version} can crash`)]);
  });

  it('throws on a findings file it cannot read', () => {
    write('chreode.deps.json', '{}');
    expect(() => startRecording(repo, () => {})).toThrow('"version": 1');
  });
});
