export const HOOK_COMMAND = 'npx --no-install chreode hook';
export const HOOK_EVENTS = ['PreToolUse', 'SessionStart', 'SubagentStart'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export const LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'prepack',
  'postpack',
  'prepublishOnly',
  'publish',
  'postpublish',
  'dependencies'
] as const;

export interface ScriptChange {
  name: string;
  from: string;
  to: string;
}

export interface ScriptSkip {
  name: string;
  match: string | null;
  reason: 'compound' | 'lifecycle' | 'unanalysable';
}

export interface WrapPlan {
  scripts: Record<string, unknown>;
  changes: ScriptChange[];
  skipped: ScriptSkip[];
}

export interface HookPlan {
  settings: Record<string, unknown>;
  added: HookEvent[];
}

export interface WrapScriptsFlags {
  dryRun?: boolean;
  check?: boolean;
  config?: string;
}

export interface HookInstallFlags {
  dryRun?: boolean;
}

export interface InstallFlags {
  dryRun?: boolean;
  protect?: boolean;
  repo?: string;
  config?: string;
}
