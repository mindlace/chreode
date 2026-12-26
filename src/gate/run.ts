import { ENV, type GateOptions } from '../scheduler/contract/env.js';
import { schedulerPaths } from '../scheduler/contract/paths.js';
import { GATE_EXIT, type GateGrant, type GateRequest } from './protocol.js';

export interface GateDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  argv: string[];
  pid: number;
  cwd: string;
  execPath: string;
  helperPath: string;
  spawnSync: (
    file: string,
    args: string[],
    options: { stdio: ['ignore', 'pipe', 'inherit']; encoding: 'utf8' }
  ) => { status: number | null; stdout: string };
  warn: (text: string) => void;
}

function parseGrant(stdout: string): GateGrant | null {
  const lines = stdout.split('\n').filter((line) => line.trim() !== '');
  const last = lines[lines.length - 1];
  if (last === undefined) return null;
  try {
    const value: unknown = JSON.parse(last);
    if (typeof value !== 'object' || value === null) return null;
    const { grantId, telemetryPath, cores } = value as Record<string, unknown>;
    if (typeof grantId !== 'string' || typeof telemetryPath !== 'string') return null;
    if (typeof cores !== 'number' || !Number.isInteger(cores) || cores < 1) {
      return { grantId, telemetryPath };
    }
    return { grantId, telemetryPath, cores };
  } catch {
    return null;
  }
}

export function runGate(options: GateOptions, deps: GateDeps): void {
  const inGrant = deps.env[ENV.grant];
  if (inGrant !== undefined && inGrant !== '') return;
  if (!schedulerPaths(deps.env).schedulerEnabled || deps.platform === 'win32') return;

  const request: GateRequest = {
    label: options.label,
    holds: options.holds ?? [],
    holderPid: deps.pid,
    cwd: deps.cwd,
    argv: deps.argv.slice(2)
  };
  const result = deps.spawnSync(deps.execPath, [deps.helperPath, JSON.stringify(request)], {
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8'
  });

  if (result.status === GATE_EXIT.granted) {
    const grant = parseGrant(result.stdout ?? '');
    if (grant !== null) {
      deps.env[ENV.grant] = grant.grantId;
      deps.env[ENV.telemetry] = grant.telemetryPath;
      if (grant.cores === undefined) delete deps.env[ENV.cores];
      else deps.env[ENV.cores] = String(grant.cores);
      return;
    }
  }
  if (result.status === GATE_EXIT.timedOut) {
    throw new Error('[chreode] timed out waiting for the scheduler');
  }
  deps.warn('[chreode] scheduler unavailable; running without it');
}
