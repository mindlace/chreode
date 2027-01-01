import { beforeEach, describe, expect, it } from 'vitest';
import { runGate, type GateDeps } from './run.js';

type SpawnArgs = Parameters<GateDeps['spawnSync']>;
type SpawnResult = ReturnType<GateDeps['spawnSync']>;

let spawned: SpawnArgs[];
let warned: string[];
let result: SpawnResult;
let d: GateDeps;

function make(over: Partial<GateDeps> = {}): GateDeps {
  return {
    env: { CHREODE_SCHEDULER_DIR: '/tmp/s' },
    platform: 'darwin',
    argv: ['/usr/bin/node', '/x/vitest.mjs', 'run', '--coverage'],
    pid: 321,
    cwd: '/repo',
    execPath: '/usr/bin/node',
    helperPath: '/pkg/dist/gate/helper.js',
    spawnSync: (...args) => {
      spawned.push(args);
      return result;
    },
    warn: (text) => warned.push(text),
    ...over
  };
}

beforeEach(() => {
  spawned = [];
  warned = [];
  result = { status: 2, stdout: '' };
  d = make();
});

describe('runGate', () => {
  it('returns at once inside a grant', () => {
    d.env.CHREODE_GRANT = 'g1';
    runGate({ label: 'unit' }, d);
    expect(spawned).toEqual([]);
  });

  it.each([
    ['the scheduler is disabled', { env: { CHREODE_NO_SCHEDULER: '1' } }],
    ['the platform is win32', { platform: 'win32' as const }]
  ])('returns at once when %s', (_name, over) => {
    d = make(over);
    runGate({ label: 'unit' }, d);
    expect([spawned, warned]).toEqual([[], []]);
  });

  it('runs the helper with the request as JSON', () => {
    runGate({ label: 'unit' }, d);
    const [file, args, options] = spawned[0];
    expect(file).toBe('/usr/bin/node');
    expect(args[0]).toBe('/pkg/dist/gate/helper.js');
    expect(JSON.parse(args[1])).toEqual({
      label: 'unit',
      holderPid: 321,
      cwd: '/repo',
      argv: ['run', '--coverage']
    });
    expect(args).toHaveLength(2);
    expect(options).toEqual({ stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  });

  it('ignores, in silence, a holds left in an untyped config', () => {
    result = { status: 0, stdout: '{"grantId":"g5","telemetryPath":"/t/g5.jsonl"}\n' };
    const options = { label: 'e2e', holds: ['port:4173'] };
    runGate(options, d);
    expect(JSON.parse(spawned[0][1][1])).not.toHaveProperty('holds');
    expect(d.env.CHREODE_GRANT).toBe('g5');
    expect(warned).toEqual([]);
  });

  it('sets the grant in the environment', () => {
    result = { status: 0, stdout: '{"grantId":"g5","telemetryPath":"/t/g5.jsonl"}\n' };
    runGate({ label: 'unit' }, d);
    expect(d.env.CHREODE_GRANT).toBe('g5');
    expect(d.env.CHREODE_TELEMETRY).toBe('/t/g5.jsonl');
    expect(warned).toEqual([]);
  });

  it('sets the cores when the grant line has them', () => {
    d.env.CHREODE_CORES = '12';
    result = { status: 0, stdout: '{"grantId":"g5","telemetryPath":"/t","cores":5}\n' };
    runGate({ label: 'unit' }, d);
    expect(d.env.CHREODE_CORES).toBe('5');
  });

  it.each([
    ['none', ''],
    ['zero', ',"cores":0'],
    ['a fraction', ',"cores":2.5'],
    ['a string', ',"cores":"5"']
  ])('takes a grant with %s for cores, and removes a stale value', (_name, cores) => {
    d.env.CHREODE_CORES = '12';
    result = { status: 0, stdout: `{"grantId":"g5","telemetryPath":"/t"${cores}}\n` };
    runGate({ label: 'unit' }, d);
    expect(d.env.CHREODE_GRANT).toBe('g5');
    expect(d.env).not.toHaveProperty('CHREODE_CORES');
  });

  it('keeps the cores it inherited inside a grant', () => {
    d.env.CHREODE_GRANT = 'g1';
    d.env.CHREODE_CORES = '3';
    runGate({ label: 'unit' }, d);
    expect(d.env.CHREODE_CORES).toBe('3');
  });

  it('takes the last non-empty line of stdout as the grant', () => {
    result = {
      status: 0,
      stdout: 'noise\n{"grantId":"g6","telemetryPath":"/t/g6.jsonl"}\n\n'
    };
    runGate({ label: 'unit' }, d);
    expect(d.env.CHREODE_GRANT).toBe('g6');
  });

  it('throws when the helper timed out', () => {
    result = { status: 3, stdout: '' };
    expect(() => runGate({ label: 'unit' }, d)).toThrow(
      '[chreode] timed out waiting for the scheduler'
    );
  });

  it.each([
    ['exit 2', { status: 2, stdout: '' }],
    ['exit 1', { status: 1, stdout: '' }],
    ['killed by a signal', { status: null, stdout: '' }],
    ['exit 0 with nothing printed', { status: 0, stdout: '' }],
    ['exit 0 with something that is not JSON', { status: 0, stdout: 'hello\n' }],
    ['exit 0 with JSON that is not a grant', { status: 0, stdout: '{"grantId":5}\n' }],
    [
      'a grant line with a failing status',
      { status: 2, stdout: '{"grantId":"g","telemetryPath":"/t"}\n' }
    ]
  ])('warns once and returns on %s', (_name, res) => {
    result = res;
    runGate({ label: 'unit' }, d);
    expect(warned).toEqual(['[chreode] scheduler unavailable; running without it']);
    expect(d.env.CHREODE_GRANT).toBeUndefined();
  });
});
