import type {
  CommandFn,
  Policy,
  PolicyFile,
  ReplayFlags,
  ReportFlags,
  SchedulerPaths
} from '../contract/index.js';
import { parseDuration, schedulerPaths } from '../contract/index.js';
import { getPolicy } from '../policy/index.js';
import { resolveLogDeps, type LogDeps } from './deps.js';
import { readLog } from './reader.js';
import { replay, type ReplayResult } from './replay.js';
import { buildReport, formatReport } from './report.js';

export interface LogCommandDeps extends LogDeps {
  paths: SchedulerPaths;
  getPolicy: (name: string) => Policy;
  readPolicyFile: (path: string) => PolicyFile | null;
  write: (text: string) => void;
}

export function resolveLogCommandDeps(deps: Partial<LogCommandDeps> = {}): LogCommandDeps {
  const base = resolveLogDeps(deps);
  return {
    ...base,
    paths: deps.paths ?? schedulerPaths(),
    getPolicy: deps.getPolicy ?? getPolicy,
    readPolicyFile:
      deps.readPolicyFile ??
      ((path) => {
        let text: string;
        try {
          text = String(base.fs.readFileSync(path, 'utf8'));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw e;
        }
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch {
          throw new Error(`policy file ${path} does not parse as JSON`);
        }
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw new Error(`policy file ${path} does not hold an object`);
        }
        const { policy, params } = value as Record<string, unknown>;
        if (policy !== undefined && typeof policy !== 'string') {
          throw new Error(`policy file ${path}: "policy" is not a string`);
        }
        if (
          params !== undefined &&
          (typeof params !== 'object' ||
            params === null ||
            Array.isArray(params) ||
            !Object.values(params).every((v) => typeof v === 'number' && Number.isFinite(v)))
        ) {
          throw new Error(`policy file ${path}: "params" is not an object of finite numbers`);
        }
        return value as PolicyFile;
      }),
    write: deps.write ?? ((t) => void process.stdout.write(t))
  };
}

function periodStart(d: LogCommandDeps, since: string | undefined): number {
  return d.now() - parseDuration(since ?? '7d');
}

export const reportCommand: CommandFn<ReportFlags, LogCommandDeps> = async (flags, _ctx, deps) => {
  const d = resolveLogCommandDeps(deps);
  let text: string;
  try {
    const since = periodStart(d, flags.since);
    const records = [...readLog(d.paths.logDir, { since }, d)];
    if (records.length === 0 && flags.json !== true) {
      text = '[chreode] no scheduler activity in this period\n';
    } else {
      const report = buildReport(records);
      text = flags.json === true ? `${JSON.stringify(report)}\n` : `${formatReport(report)}\n`;
    }
  } catch (e) {
    d.error(`[chreode] ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  d.write(text);
  return 0;
};

export const replayCommand: CommandFn<ReplayFlags, LogCommandDeps> = async (flags, _ctx, deps) => {
  const d = resolveLogCommandDeps(deps);
  let result: ReplayResult;
  try {
    const since = periodStart(d, flags.since);
    const policy = d.getPolicy(flags.policy);
    let params: Record<string, number>;
    if (flags.params !== undefined) {
      const file = d.readPolicyFile(flags.params);
      if (file === null) throw new Error(`cannot read params file ${flags.params}`);
      params = file.params ?? {};
    } else {
      params = d.readPolicyFile(d.paths.policyFile)?.params ?? {};
    }
    result = replay(readLog(d.paths.logDir, { since }, d), policy, params);
  } catch (e) {
    d.error(`[chreode] ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const share =
    result.decisions === 0 ? 'n/a' : `${Math.round((result.same / result.decisions) * 100)}%`;
  d.write(
    [
      `replay of ${result.policy} over ${result.decisions} decisions`,
      `same ${result.same} (${share})`,
      `admitted another unit ${result.admittedOther}`,
      `admitted where recorded waited ${result.admittedWhereRecordedWaited}`,
      `waited where recorded admitted ${result.waitedWhereRecordedAdmitted}`
    ].join('\n') + '\n'
  );
  return 0;
};
