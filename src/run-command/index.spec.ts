import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { fakeExec } from '../../test/support/fake-exec.js';
import { fakeSession, memoryJobs, type FakeSession } from '../scheduler/contract/fakes.js';
import {
  variantOf,
  type JobSpec,
  type RunContext,
  type RunFlags,
  type UnitSpec
} from '../scheduler/contract/index.js';
import { runCommand, type RunCommandDeps } from './index.js';

type Signalled = (signal: NodeJS.Signals) => void;

function setup(
  over: Partial<RunCommandDeps> = {},
  opts: { env?: NodeJS.ProcessEnv; session?: FakeSession } = {}
) {
  const rec = { err: '', out: '' };
  const session =
    opts.session ?? fakeSession({ env: { CHREODE_GRANT: 'g1', CHREODE_TELEMETRY: '/t' } });
  const requests: Array<{ request: { origin: string; units: UnitSpec[] }; deps: unknown }> = [];
  const spawned: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
  const children: EventEmitter[] = [];
  const killed: Array<[number, NodeJS.Signals]> = [];
  let markSpawned: () => void = () => {};
  const firstSpawn = new Promise<void>((resolve) => {
    markSpawned = resolve;
  });
  const submitted: JobSpec[] = [];
  const store = memoryJobs();
  const state = {
    signalHandler: null as Signalled | null,
    unsubscribed: false,
    onSignalCalls: 0,
    clock: [1000, 1250]
  };
  const deps: RunCommandDeps = {
    jobs: {
      ...store,
      submitJob: (spec) => {
        submitted.push(spec);
        return store.submitJob(spec);
      }
    },
    watchToEnd: () => Promise.resolve(7),
    io: {
      stdout: {
        write: (s: string) => {
          rec.out += s;
          return true;
        }
      } as unknown as NodeJS.WritableStream,
      stderr: {
        write: (s: string) => {
          rec.err += s;
          return true;
        }
      } as unknown as NodeJS.WritableStream,
      stdinIsTerminal: false,
      onSigint: () => () => {}
    },
    exec: fakeExec({}).exec,
    env: { CHREODE_SCHEDULER_DIR: '/tmp/s', PATH: '/bin', ...opts.env },
    argv: [],
    cwd: () => '/repo/pkg',
    loadConfig: () => () => Promise.reject(new Error('unused')),
    openSession: ((request: { origin: string; units: UnitSpec[] }, sessionDeps: unknown) => {
      requests.push({ request, deps: sessionDeps });
      return Promise.resolve(session);
    }) as unknown as RunCommandDeps['openSession'],
    repo: () => 'o/r',
    spawn: ((file: string, args: string[], options: Record<string, unknown>) => {
      spawned.push({ file, args, options });
      const child = new EventEmitter() as EventEmitter & { pid?: number };
      child.pid = 4242;
      children.push(child);
      markSpawned();
      return child;
    }) as unknown as RunCommandDeps['spawn'],
    onSignal: (fn) => {
      state.onSignalCalls += 1;
      state.signalHandler = fn;
      return () => {
        state.unsubscribed = true;
      };
    },
    kill: (pid, signal) => {
      killed.push([pid, signal]);
    },
    now: () => state.clock.shift() ?? 0,
    ...over
  };
  return {
    deps,
    rec,
    session,
    submitted,
    requests,
    spawned,
    children,
    killed,
    state,
    firstSpawn,
    markSpawned
  };
}

const flags = (over: Partial<RunFlags> = {}): RunFlags => ({
  detach: false,
  command: ['/usr/bin/npm', 'run', 'build'],
  ...over
});

async function started(t: ReturnType<typeof setup>): Promise<EventEmitter> {
  await t.firstSpawn;
  return t.children[0];
}

describe('runCommand', () => {
  it('rejects a missing command', async () => {
    const t = setup();
    expect(await runCommand(flags({ command: [] }), null, t.deps)).toBe(1);
    expect(t.rec.err).toBe('[chreode] run needs a command after --\n');
    expect(t.requests).toEqual([]);
    expect(t.submitted).toEqual([]);
  });

  it('builds the unit from the command', async () => {
    const t = setup();
    const done = runCommand(flags(), null, t.deps);
    (await started(t)).emit('exit', 0, null);
    await done;
    const command = ['/usr/bin/npm', 'run', 'build'];
    expect(t.requests[0].request).toEqual({
      origin: 'run',
      units: [
        {
          key: { repo: 'o/r', label: 'run:npm', variant: variantOf(command) },
          cwd: '/repo/pkg',
          command: '/usr/bin/npm run build',
          holds: []
        }
      ]
    });
  });

  it('takes the label and holds from the flags', async () => {
    const t = setup();
    const done = runCommand(flags({ label: 'build', holds: ['port:1'] }), null, t.deps);
    (await started(t)).emit('exit', 0, null);
    await done;
    const unit = t.requests[0].request.units[0];
    expect(unit.key.label).toBe('build');
    expect(unit.holds).toEqual(['port:1']);
  });

  it('starts the command without a shell, in its own group', async () => {
    const t = setup();
    const done = runCommand(flags(), null, t.deps);
    (await started(t)).emit('exit', 0, null);
    await done;
    expect(t.spawned[0].file).toBe('/usr/bin/npm');
    expect(t.spawned[0].args).toEqual(['run', 'build']);
    expect(t.spawned[0].options).toEqual({
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      cwd: '/repo/pkg',
      env: { ...t.deps.env, CHREODE_GRANT: 'g1', CHREODE_TELEMETRY: '/t' }
    });
    expect(t.session.started).toEqual([{ grantId: 'g1', rootPid: 4242, pgid: 4242 }]);
  });

  it('does not pass on an allowance from before a grant that has none', async () => {
    const t = setup({}, { env: { CHREODE_CORES: '12' } });
    const done = runCommand(flags(), null, t.deps);
    (await started(t)).emit('exit', 0, null);
    await done;
    expect(t.spawned[0].options.env).not.toHaveProperty('CHREODE_CORES');
  });

  it('stays in the caller group inside a grant', async () => {
    const t = setup({}, { env: { CHREODE_GRANT: 'outer' } });
    const done = runCommand(flags(), null, t.deps);
    (await started(t)).emit('exit', 0, null);
    await done;
    expect(t.spawned[0].options.detached).toBe(false);
    expect(t.session.started).toEqual([{ grantId: 'g1', rootPid: 4242, pgid: 4242 }]);
  });

  it('passes the exit code through', async () => {
    const ok = setup();
    const done = runCommand(flags(), null, ok.deps);
    (await started(ok)).emit('exit', 0, null);
    expect(await done).toBe(0);
    expect(ok.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'passed', exitCode: 0, durationMs: 250 } }
    ]);
    expect(ok.session.closed).toBe(true);
    expect(ok.state.unsubscribed).toBe(true);
    expect(ok.rec.err).toBe('');

    const bad = setup();
    const failing = runCommand(flags(), null, bad.deps);
    (await started(bad)).emit('exit', 3, null);
    expect(await failing).toBe(3);
    expect(bad.session.released[0].outcome).toMatchObject({ state: 'failed', exitCode: 3 });
  });

  it('reports a command that cannot start', async () => {
    const t = setup({
      spawn: (() => {
        const child = new EventEmitter();
        t.children.push(child);
        t.spawned.push({ file: 'nope', args: [], options: {} });
        t.markSpawned();
        return child;
      }) as unknown as RunCommandDeps['spawn']
    });
    const done = runCommand(flags({ command: ['nope'] }), null, t.deps);
    (await started(t)).emit('error', new Error('spawn nope ENOENT'));
    expect(await done).toBe(1);
    expect(t.rec.err).toBe('[chreode] could not start nope: spawn nope ENOENT\n');
    expect(t.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 0 } }
    ]);
    expect(t.session.started).toEqual([]);
    expect(t.state.onSignalCalls).toBe(0);
    expect(t.session.closed).toBe(true);
  });

  it('reports a spawn that throws', async () => {
    const t = setup({
      spawn: (() => {
        throw new Error('bad argument');
      }) as unknown as RunCommandDeps['spawn']
    });
    expect(await runCommand(flags({ command: ['nope'] }), null, t.deps)).toBe(1);
    expect(t.rec.err).toBe('[chreode] could not start nope: bad argument\n');
    expect(t.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'failed', exitCode: null, durationMs: 0 } }
    ]);
    expect(t.state.onSignalCalls).toBe(0);
    expect(t.session.closed).toBe(true);
  });

  it('forwards signals to the group', async () => {
    const term = setup();
    const done = runCommand(flags(), null, term.deps);
    const child = await started(term);
    term.state.signalHandler?.('SIGTERM');
    expect(term.killed).toEqual([[-4242, 'SIGTERM']]);
    child.emit('exit', null, 'SIGTERM');
    expect(await done).toBe(1);
    expect(term.session.released[0].outcome).toMatchObject({
      state: 'interrupted',
      exitCode: null
    });

    const int = setup();
    const interrupted = runCommand(flags(), null, int.deps);
    const intChild = await started(int);
    int.state.signalHandler?.('SIGINT');
    intChild.emit('exit', 130, null);
    expect(await interrupted).toBe(130);
    expect(int.session.released[0].outcome).toMatchObject({
      state: 'interrupted',
      exitCode: 130
    });
  });

  it('forwards signals to the child alone inside a grant', async () => {
    const t = setup({}, { env: { CHREODE_GRANT: 'outer' } });
    const done = runCommand(flags(), null, t.deps);
    const child = await started(t);
    t.state.signalHandler?.('SIGINT');
    expect(t.killed).toEqual([[4242, 'SIGINT']]);
    child.emit('exit', 130, null);
    await done;
  });

  it('ignores a kill that throws', async () => {
    const t = setup({
      kill: () => {
        throw new Error('ESRCH');
      }
    });
    const done = runCommand(flags(), null, t.deps);
    const child = await started(t);
    expect(() => t.state.signalHandler?.('SIGTERM')).not.toThrow();
    child.emit('exit', null, 'SIGTERM');
    expect(await done).toBe(1);
    expect(t.session.released[0].outcome.state).toBe('interrupted');
  });

  it('fails a command killed by a signal it did not forward', async () => {
    const t = setup();
    const done = runCommand(flags(), null, t.deps);
    (await started(t)).emit('exit', null, 'SIGKILL');
    expect(await done).toBe(1);
    expect(t.session.released[0].outcome).toMatchObject({ state: 'failed', exitCode: null });
  });

  it('reports a rejected acquire', async () => {
    const session = fakeSession({ rejectAcquire: { at: 0, error: new Error('waited too long') } });
    const t = setup({}, { session });
    expect(await runCommand(flags(), null, t.deps)).toBe(1);
    expect(t.rec.err).toBe('[chreode] waited too long\n');
    expect(t.spawned).toEqual([]);
    expect(session.closed).toBe(true);
  });

  it('hands the context to the session', async () => {
    const ctx: RunContext = {
      signal: new AbortController().signal,
      onWait: () => {},
      onStep: () => {},
      cancel: () => {},
      testing: () => {}
    };
    const withCtx = setup();
    const a = runCommand(flags(), ctx, withCtx.deps);
    (await started(withCtx)).emit('exit', 0, null);
    await a;
    expect(withCtx.requests[0].deps).toMatchObject({ onWait: ctx.onWait, signal: ctx.signal });
    expect(withCtx.requests[0].deps).toHaveProperty('env', withCtx.deps.env);

    const without = setup();
    const b = runCommand(flags(), null, without.deps);
    (await started(without)).emit('exit', 0, null);
    await b;
    expect(without.requests[0].deps).not.toHaveProperty('onWait');
    expect(without.requests[0].deps).not.toHaveProperty('signal');
    expect(without.requests[0].deps).toHaveProperty('env', without.deps.env);
  });

  it('gives the session a log that writes to stderr', async () => {
    const t = setup();
    const done = runCommand(flags(), null, t.deps);
    (await started(t)).emit('exit', 0, null);
    await done;
    const { log } = t.requests[0].deps as { log: (m: string) => void };
    t.rec.err = '';
    log('[chreode] waiting');
    expect(t.rec.err).toBe('[chreode] waiting\n');
    expect(t.rec.out).toBe('');
  });

  it('releases as interrupted after a forwarded signal even on exit 0', async () => {
    const t = setup();
    const done = runCommand(flags(), null, t.deps);
    const child = await started(t);
    t.state.signalHandler?.('SIGTERM');
    child.emit('exit', 0, null);
    expect(await done).toBe(0);
    expect(t.session.released).toEqual([
      { grantId: 'g1', outcome: { state: 'interrupted', exitCode: 0, durationMs: 250 } }
    ]);
  });

  describe('--json inline', () => {
    const json = (over: Partial<RunFlags> = {}) => flags({ json: true, ...over });
    const report = (code: number) => `{"exitCode":${code},"steps":[]}\n`;

    it('writes the report after the command exits', async () => {
      const t = setup();
      const done = runCommand(json(), null, t.deps);
      (await started(t)).emit('exit', 3, null);
      expect(await done).toBe(3);
      expect(t.rec.out).toBe(report(3));
    });
    it('writes it for a command that cannot start', async () => {
      const t = setup();
      const done = runCommand(json(), null, t.deps);
      (await started(t)).emit('error', new Error('ENOENT'));
      await done;
      expect(t.rec.out).toBe(report(1));
    });
    it('writes it for a spawn that throws', async () => {
      const t = setup({
        spawn: (() => {
          throw new Error('bad');
        }) as unknown as RunCommandDeps['spawn']
      });
      await runCommand(json(), null, t.deps);
      expect(t.rec.out).toBe(report(1));
    });
    it('writes it for a rejected acquire', async () => {
      const session = fakeSession({ rejectAcquire: { at: 0, error: new Error('late') } });
      const t = setup({}, { session });
      await runCommand(json(), null, t.deps);
      expect(t.rec.out).toBe(report(1));
    });
    it('writes none with a context', async () => {
      const t = setup();
      const ctx: RunContext = {
        signal: new AbortController().signal,
        onWait: () => {},
        onStep: () => {},
        cancel: () => {},
        testing: () => {}
      };
      const done = runCommand(json(), ctx, t.deps);
      (await started(t)).emit('exit', 0, null);
      await done;
      expect(t.rec.out).toBe('');
    });
    it('writes none for a missing command', async () => {
      const t = setup();
      await runCommand(json({ command: [] }), null, t.deps);
      expect(t.rec.out).toBe('');
    });
    it('writes none without --json', async () => {
      const t = setup();
      const done = runCommand(flags(), null, t.deps);
      (await started(t)).emit('exit', 0, null);
      await done;
      expect(t.rec.out).toBe('');
    });
  });

  it('submits a run job', async () => {
    const t = setup({ argv: ['--', 'npm', 'test'] });
    const code = await runCommand({ command: ['npm', 'test'] }, null, t.deps);
    expect(code).toBe(7);
    expect(t.submitted).toHaveLength(1);
    expect(t.submitted[0]).toMatchObject({ kind: 'run', cwd: '/repo/pkg', head: null });
    expect(t.spawned).toEqual([]);
    expect(t.requests).toEqual([]);
  });

  it('runs inline when the submission fails', async () => {
    const t = setup({ jobs: memoryJobs({ failSubmit: new Error('disk full') }) });
    const done = runCommand({ command: ['npm', 'test'] }, null, t.deps);
    (await started(t)).emit('exit', 5, null);
    expect(await done).toBe(5);
  });
});
