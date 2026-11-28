import type { MediatedCommand } from '../config/types.js';
import { repoConfigLoader } from '../config/repo.js';
import { ENV } from '../scheduler/contract/index.js';
import type { CommandFn } from '../scheduler/contract/index.js';
import { sessionContext } from './context.js';
import { decideCommand } from './decide.js';

export interface HookDeps {
  readStdin: () => Promise<string>;
  loadMediate: () => Promise<MediatedCommand[]>;
  env: NodeJS.ProcessEnv;
  write: (text: string) => void;
}

/** `[chreode] the hook failed, so this command is refused: <message>` */
export function reasonFailed(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `[chreode] the hook failed, so this command is refused: ${message}`;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function defaultDeps(): HookDeps {
  return {
    readStdin: readAllStdin,
    loadMediate: async () => (await repoConfigLoader(undefined)()).mediate,
    env: process.env,
    write: (text) => {
      process.stdout.write(text);
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deny(reason: string): object {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason
    }
  };
}

async function readInput(deps: HookDeps): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await deps.readStdin());
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function answerContext(event: string, deps: HookDeps): Promise<void> {
  try {
    const text = sessionContext(await deps.loadMediate());
    if (text === null) return;
    const output = { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
    deps.write(JSON.stringify(output) + '\n');
  } catch {
    // no context is better than a failing session start
  }
}

async function answerPreToolUse(input: Record<string, unknown>, deps: HookDeps): Promise<void> {
  if (input['tool_name'] !== 'Bash') return;
  const toolInput = input['tool_input'];
  const command = isRecord(toolInput) ? toolInput['command'] : undefined;
  if (typeof command !== 'string' || command === '') return;
  if (deps.env[ENV.grant]) return;
  let mediate: MediatedCommand[];
  try {
    mediate = await deps.loadMediate();
  } catch {
    return;
  }
  try {
    const decision = decideCommand(command, mediate);
    if (!decision.allow) deps.write(JSON.stringify(deny(decision.reason)) + '\n');
  } catch (error) {
    try {
      deps.write(JSON.stringify(deny(reasonFailed(error))) + '\n');
    } catch {
      // give up silently
    }
  }
}

export const hookCommand: CommandFn<Record<string, never>, HookDeps> = async (
  _flags,
  _ctx,
  deps
) => {
  try {
    const resolved: HookDeps = { ...defaultDeps(), ...deps };
    const input = await readInput(resolved);
    if (input === null) return 0;
    const event =
      typeof input['hook_event_name'] === 'string' ? input['hook_event_name'] : 'PreToolUse';
    if (event === 'SessionStart' || event === 'SubagentStart') {
      await answerContext(event, resolved);
    } else if (event === 'PreToolUse') {
      await answerPreToolUse(input, resolved);
    }
  } catch {
    // the hook never fails the agent
  }
  return 0;
};
