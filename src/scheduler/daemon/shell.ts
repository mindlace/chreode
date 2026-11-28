import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import os from 'node:os';
import { fileLock, type Release } from '../../lock/machine-lock.js';
import { readTelemetry } from '../../telemetry/index.js';
import { IDLE_EXIT_MS, schedulerPaths } from '../contract/index.js';
import { loadHistory, openLog } from '../log/index.js';
import { getPolicy } from '../policy/index.js';
import { createProbe } from '../probe/index.js';
import { createCore } from './core.js';
import { lineDecoder } from './framing.js';
import { choosePolicy, loadHistoryOrEmpty, readPolicyFile } from './startup.js';
import type { LogWriter } from '../contract/index.js';
import type { Core, DaemonDeps } from './types.js';

const IDLE_CHECK_MS = 5000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM';
  }
}

function realSetTimer(fn: () => void, ms: number): { cancel(): void } {
  const handle = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(handle) };
}

function packageVersion(): string {
  const pkg = JSON.parse(
    readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
  ) as { version: string };
  return pkg.version;
}

/** The core reports bare lines; the daemon log wants every line to start with the prefix. */
export function prefixCoreErrors(error: (m: string) => void): (m: string) => void {
  return (m) => error(`[chreode] scheduler: ${m}`);
}

function attach(socket: Socket, core: Core): void {
  const handle = core.connect({
    send(message) {
      if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n');
    },
    close() {
      socket.end();
    }
  });
  const push = lineDecoder(
    (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        message = line;
      }
      handle.receive(message);
    },
    () => socket.destroy()
  );
  socket.on('data', push);
  socket.on('error', () => {});
  socket.on('close', () => handle.closed());
}

export async function startDaemon(
  env: NodeJS.ProcessEnv,
  overrides: Partial<DaemonDeps> = {}
): Promise<number> {
  const error = overrides.error ?? ((m: string) => console.error(m));
  const paths = overrides.paths ?? schedulerPaths(env);
  const now = overrides.now ?? Date.now;
  const setTimer = overrides.setTimer ?? realSetTimer;
  const removeFile = overrides.removeFile ?? ((p: string) => rmSync(p, { force: true }));

  // 1
  if (!paths.schedulerEnabled) {
    error('[chreode] scheduler: disabled in this environment, not starting');
    return 1;
  }
  // 2
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  chmodSync(paths.dir, 0o700);
  // 3
  let release: Release;
  try {
    release = await fileLock({
      label: 'scheduler',
      lockPath: paths.leaderLock,
      maxWaitMs: 0,
      log: () => {}
    }).acquire();
  } catch {
    error('[chreode] scheduler: another scheduler holds the leadership lock, not starting');
    return 1;
  }

  // 4
  let core: Core | null = null;
  let shuttingDown = false;
  const early: Socket[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (shuttingDown) socket.destroy();
    else if (core === null) early.push(socket);
    else attach(socket, core);
  });
  try {
    removeFile(paths.socket);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.socket, () => {
        server.off('error', reject);
        resolve();
      });
    });
    chmodSync(paths.socket, 0o600);
    server.on('error', (err) => {
      error(`[chreode] scheduler: server error: ${err.message}`);
    });
  } catch (err) {
    error(
      `[chreode] scheduler: cannot listen on ${paths.socket}: ${err instanceof Error ? err.message : String(err)}`
    );
    server.close();
    try {
      await release();
    } catch (releaseErr) {
      error(`[chreode] scheduler: cannot release leadership lock: ${String(releaseErr)}`);
    }
    return 1;
  }

  const guarded = async (what: string, step: () => void | Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (err) {
      error(
        `[chreode] scheduler: ${what} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };
  let log: LogWriter | undefined;
  /** The shell's own parts of stopping, in the spec's order; a failed start and a stop share it. */
  const closeDown = async (): Promise<void> => {
    shuttingDown = true;
    await guarded('closing the server', () => {
      server.close();
      // The core half-closed each connection; a client that keeps its end open must not hold the process.
      for (const socket of sockets) socket.destroy();
    });
    await guarded('removing the socket file', () => removeFile(paths.socket));
    if (log !== undefined) await guarded('closing the log', () => log?.close());
    await guarded('releasing the leadership lock', () => release());
  };

  // 5, 6, 7 (with the core created after 6)
  let idleTimer: { cancel(): void } | null = null;
  const onSignal = (): void => {
    if (core !== null) void core.stop('signal');
  };
  const cancelIdle = (): void => idleTimer?.cancel();
  const armIdle = (): void => {
    idleTimer = setTimer(() => {
      const since = core?.idleSince() ?? null;
      if (since !== null && now() - since >= IDLE_EXIT_MS) void core?.stop('idle');
      armIdle();
    }, IDLE_CHECK_MS);
  };
  let theCore: Core;
  try {
    const file = readPolicyFile(() => readFileSync(paths.policyFile, 'utf8'), error);
    const policy = overrides.policy ?? choosePolicy(file, getPolicy, error);
    const params = overrides.params ?? file.params ?? {};
    const machine = overrides.machine ?? {
      platform: process.platform,
      cores: os.availableParallelism(),
      totalMemBytes: os.totalmem()
    };
    const chreodeVersion = overrides.chreodeVersion ?? packageVersion();
    log = overrides.log ?? openLog(paths.logDir);
    log.append({
      v: 1,
      at: now(),
      type: 'scheduler-start',
      schedulerPid: process.pid,
      chreodeVersion,
      policy: policy.name,
      policyVersion: policy.version,
      params,
      machine
    });

    theCore = createCore({
      paths,
      machine,
      policy,
      params,
      probe: overrides.probe ?? createProbe(),
      log,
      readTelemetry: overrides.readTelemetry ?? readTelemetry,
      removeFile,
      pidAlive: overrides.pidAlive ?? pidAlive,
      now,
      setTimer,
      newId: overrides.newId ?? randomUUID,
      chreodeVersion,
      error: prefixCoreErrors(error)
    });
    core = theCore;

    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    armIdle();

    for (const socket of early.splice(0)) attach(socket, theCore);
    const history = loadHistoryOrEmpty(
      () => (overrides.loadHistory ?? (() => loadHistory(paths.logDir)))(),
      error
    );
    theCore.ready(history);
  } catch (err) {
    error(`[chreode] scheduler: cannot start: ${err instanceof Error ? err.message : String(err)}`);
    // The core is not stopped: it is idle here, so it holds no timer, and a stop would log a stop
    // record for a scheduler that never served.
    cancelIdle();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    await closeDown();
    return 1;
  }

  await theCore.stopped;
  process.off('SIGTERM', onSignal);
  process.off('SIGINT', onSignal);
  await guarded('cancelling the idle check', cancelIdle);
  await closeDown();
  return 0;
}
