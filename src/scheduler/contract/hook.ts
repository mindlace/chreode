export type HookDecision = { allow: true } | { allow: false; reason: string };

export type ScriptAnalysis =
  | { kind: 'clear' }
  | { kind: 'mediated'; match: string; simple: boolean }
  | { kind: 'unanalysable' };
