import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOOK_COMMAND } from '../scheduler/contract/index.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'chreode hook-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const manifest = (json: object) => writeFileSync(join(root, 'package.json'), JSON.stringify(json));
const USES = { devDependencies: { '@mindlace/chreode': '^0.4.4' } };

function install(script: string): void {
  const bin = join(root, 'node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'chreode'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, 'chreode'), 0o755);
}

function runHook(cwd = root) {
  const r = spawnSync('sh', ['-c', HOOK_COMMAND], { cwd, input: 'the input', encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('HOOK_COMMAND in a shell', () => {
  it.each([
    ['no package.json', null],
    ['a package.json without chreode', { name: 'other' }],
    ['the package.json of chreode itself', { name: '@mindlace/chreode' }]
  ])('is silent and succeeds with %s', (_case, json) => {
    if (json) manifest(json);
    expect(runHook()).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it('names the remedy when chreode is a dependency but not installed', () => {
    manifest(USES);
    const sub = join(root, 'a/b');
    mkdirSync(sub, { recursive: true });
    expect(runHook(sub)).toEqual({
      status: 1,
      stdout: '',
      stderr: `[chreode] chreode is not installed in ${root}, so its hook did not run. To fix: run npm install there.\n`
    });
  });

  it('names the remedy when the installed chreode has no hook command', () => {
    manifest(USES);
    install(`echo "error: unknown command 'hook'" >&2; exit 1`);
    const { status, stdout, stderr } = runHook();
    expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
    expect(stderr.split('\n')[0]).toContain(
      `[chreode] the chreode installed in ${root} is too old for chreode hook`
    );
    expect(stderr.split('\n')[0]).toContain('npm install -D @mindlace/chreode@latest');
  });

  it('passes input, output and exit status through, from a subdirectory too', () => {
    install('echo "$1: $(cat)"; echo oops >&2; exit 2');
    const sub = join(root, 'a');
    mkdirSync(sub);
    expect(runHook(sub)).toEqual({ status: 2, stdout: 'hook: the input\n', stderr: 'oops\n' });
  });
});
