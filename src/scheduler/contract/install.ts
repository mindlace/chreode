/** The command `hook install` writes into .claude/settings.json, for a POSIX shell.
 *
 *  It covers trees the hook itself cannot: Claude Code keeps running a session's hooks after
 *  the session moves to another repo or worktree, where chreode may be missing or too old to
 *  have `hook`. It does not go through npx, which prints its own notices first on stderr, and
 *  Claude Code shows only the first line of a failed hook's stderr. */
export const HOOK_COMMAND = [
  // The nearest installed chreode, looked up from the working directory as npx does.
  'd=$PWD; while [ -n "$d" ] && [ ! -e "$d/node_modules/.bin/chreode" ]; do d=${d%/*}; done;',
  // None: say so where a package.json depends on chreode, and stay silent anywhere else.
  'if [ -z "$d" ]; then d=$PWD;',
  `while [ -n "$d" ] && ! grep -qs '"@mindlace/chreode" *:' "$d/package.json"; do d=\${d%/*}; done;`,
  '[ -n "$d" ] || exit 0;',
  'echo "[chreode] chreode is not installed in $d, so its hook did not run. To fix: run npm install there." >&2; exit 1; fi;',
  // Keep stdout, which carries the hook's answer, and hold stderr to recognise an old version.
  '{ e=$("$d/node_modules/.bin/chreode" hook 2>&1 >&3); s=$?; } 3>&1;',
  `case $e in *"unknown command 'hook'"*)`,
  'echo "[chreode] the chreode installed in $d is too old for chreode hook, so the hook did not run. To fix: run npm install -D @mindlace/chreode@latest there, or merge a branch that has the update and run npm install." >&2; exit 1;; esac;',
  '[ -z "$e" ] || printf \'%s\\n\' "$e" >&2; exit $s'
].join(' ');
/** Commands earlier versions wrote, which `hook install` replaces with HOOK_COMMAND. */
export const OLD_HOOK_COMMANDS: readonly string[] = ['npx --no-install chreode hook'];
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
  /** Events whose hook an earlier version wrote, now given the current command. */
  updated: HookEvent[];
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
