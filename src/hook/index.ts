import type { MediatedCommand } from '../config/types.js';
import type { CommandFn, HookDecision, ScriptAnalysis } from '../scheduler/contract/index.js';

export function decideCommand(
  _command: string,
  _mediate: readonly MediatedCommand[]
): HookDecision {
  throw new Error('not implemented: decideCommand');
}

export function analyseScript(_body: string, _mediate: readonly MediatedCommand[]): ScriptAnalysis {
  throw new Error('not implemented: analyseScript');
}

export function sessionContext(_mediate: readonly MediatedCommand[]): string | null {
  throw new Error('not implemented: sessionContext');
}

export const hookCommand: CommandFn<Record<string, never>> = () => {
  throw new Error('not implemented: hookCommand');
};
