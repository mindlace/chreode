import type { LogRecord, Policy } from '../contract/index.js';

export interface ReplayResult {
  policy: string;
  decisions: number;
  same: number;
  admittedOther: number;
  admittedWhereRecordedWaited: number;
  waitedWhereRecordedAdmitted: number;
}

export function replay(
  records: Iterable<LogRecord>,
  policy: Policy,
  params: Record<string, number>
): ReplayResult {
  const result: ReplayResult = {
    policy: policy.name,
    decisions: 0,
    same: 0,
    admittedOther: 0,
    admittedWhereRecordedWaited: 0,
    waitedWhereRecordedAdmitted: 0
  };
  for (const record of records) {
    if (record.type !== 'decision') continue;
    const replayed = policy.decide({ ...record.input, params }).admit;
    const recorded = record.decision.admit;
    result.decisions++;
    if (replayed === recorded) result.same++;
    else if (replayed !== null && recorded !== null) result.admittedOther++;
    else if (recorded === null) result.admittedWhereRecordedWaited++;
    else result.waitedWhereRecordedAdmitted++;
  }
  return result;
}
