import { describe, expect, it } from 'vitest';
import type { MediatedCommand } from '../config/types.js';
import { hookCommand as indexHook, sessionContext as indexContext } from './index.js';
import { hookCommand } from './command.js';
import { sessionContext } from './context.js';
import type { HookDeps } from './command.js';

const defaultMediate: MediatedCommand[] = [
  { match: 'tsc', use: 'npm run typecheck' },
  { match: 'vitest', use: 'npm run test:unit -- <files>' }
];

interface Opts {
  mediate?: MediatedCommand[];
  loadError?: Error;
  env?: NodeJS.ProcessEnv;
  rejectRead?: boolean;
  throwWrite?: boolean;
}

async function run(input: unknown, opts: Opts = {}) {
  const out: string[] = [];
  let loads = 0;
  const deps: HookDeps = {
    readStdin: () =>
      opts.rejectRead
        ? Promise.reject(new Error('read failed'))
        : Promise.resolve(typeof input === 'string' ? input : JSON.stringify(input)),
    loadMediate: () => {
      loads += 1;
      return opts.loadError
        ? Promise.reject(opts.loadError)
        : Promise.resolve(opts.mediate ?? defaultMediate);
    },
    env: opts.env ?? {},
    write: (text) => {
      if (opts.throwWrite) throw new Error('write failed');
      out.push(text);
    }
  };
  const code = await hookCommand({}, null, deps);
  return { code, out, loads };
}

const bash = (command: unknown) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command }
});

const throwingMediate = (): MediatedCommand[] => [
  {
    get match(): string {
      throw new Error('boom');
    },
    use: 'x'
  } as MediatedCommand
];

describe('hookCommand PreToolUse', () => {
  const denial = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        '[chreode] `vitest` runs through the test queue here. Use: npm run test:unit -- <files>'
    }
  };

  it('denies a mediated command', async () => {
    const { code, out } = await run(bash('vitest run'));
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(denial);
    expect(out[0]!.endsWith('\n')).toBe(true);
  });

  it('treats a missing event name as PreToolUse', async () => {
    const { hook_event_name: _drop, ...rest } = bash('vitest run');
    const { code, out } = await run(rest);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(denial);
  });

  const cases: [string, unknown, number][] = [
    ['an unmediated command', bash('ls'), 1],
    ['a command already routed through chreode', bash('npx chreode run -- vitest'), 1],
    ['text that is not json', 'not json', 0],
    ['an empty input', '', 0],
    ['null', 'null', 0],
    ['an array', '[]', 0],
    ['a string', '"x"', 0],
    ['a non-Bash tool', { tool_name: 'Read', tool_input: { command: 'vitest' } }, 0],
    ['no tool_input', { tool_name: 'Bash' }, 0],
    ['a string tool_input', { tool_name: 'Bash', tool_input: 'vitest' }, 0],
    ['a numeric command', bash(7), 0],
    ['an empty command', bash(''), 0]
  ];
  it.each(cases)('allows %s', async (_name, input, loads) => {
    const r = await run(input);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([]);
    expect(r.loads).toBe(loads);
  });

  it('allows when stdin cannot be read', async () => {
    const r = await run('', { rejectRead: true });
    expect(r).toEqual({ code: 0, out: [], loads: 0 });
  });

  it('allows without loading when a grant is set', async () => {
    const r = await run(bash('vitest'), { env: { CHREODE_GRANT: 'g1' } });
    expect(r).toEqual({ code: 0, out: [], loads: 0 });
  });

  it('denies when the grant is empty', async () => {
    const r = await run(bash('vitest'), { env: { CHREODE_GRANT: '' } });
    expect(r.out).toHaveLength(1);
  });

  it('allows when the config fails to load', async () => {
    const r = await run(bash('vitest'), { loadError: new Error('bad config') });
    expect(r.code).toBe(0);
    expect(r.out).toEqual([]);
  });

  it('allows with an empty list', async () => {
    const r = await run(bash('vitest'), { mediate: [] });
    expect(r.out).toEqual([]);
  });

  it('refuses when something throws after loading', async () => {
    const r = await run(bash('vitest'), { mediate: throwingMediate() });
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    expect(JSON.parse(r.out[0]!)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '[chreode] the hook failed, so this command is refused: boom'
      }
    });
  });

  it('resolves to 0 when write always throws', async () => {
    const r = await run(bash('vitest'), { throwWrite: true });
    expect(r.code).toBe(0);
  });
});

describe('hookCommand context events', () => {
  const events = ['SessionStart', 'SubagentStart'];
  const input = (event: string) => ({ hook_event_name: event, source: 'compact' });

  it.each(events)('%s writes the session context', async (event) => {
    const r = await run(input(event));
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    expect(JSON.parse(r.out[0]!)).toEqual({
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: sessionContext(defaultMediate)
      }
    });
    expect(r.out[0]!.endsWith('\n')).toBe(true);
  });

  it.each(events)('%s writes nothing for an empty list', async (event) => {
    const r = await run(input(event), { mediate: [] });
    expect(r).toMatchObject({ code: 0, out: [] });
  });

  it.each(events)('%s writes nothing when the load fails', async (event) => {
    const r = await run(input(event), { loadError: new Error('bad config') });
    expect(r).toMatchObject({ code: 0, out: [] });
  });

  it.each(events)('%s writes nothing when a match getter throws', async (event) => {
    const r = await run(input(event), { mediate: throwingMediate() });
    expect(r).toMatchObject({ code: 0, out: [] });
  });

  it.each(events)('%s still writes the context with a grant', async (event) => {
    const r = await run(input(event), { env: { CHREODE_GRANT: 'g1' } });
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
  });
});

describe('hookCommand other events', () => {
  it.each([
    { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'vitest' } },
    { hook_event_name: 'Stop' }
  ])('writes nothing for %j', async (input) => {
    expect(await run(input)).toEqual({ code: 0, out: [], loads: 0 });
  });
});

describe('index re-exports', () => {
  it('exposes the real implementations', () => {
    expect(indexHook).toBe(hookCommand);
    expect(indexContext).toBe(sessionContext);
  });
});
