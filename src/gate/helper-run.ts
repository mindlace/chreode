import { defaultExec } from '../run/exec.js';
import { resolveDeps, type ClientDeps } from '../scheduler/client/deps.js';
import { connectScheduler, SchedulerUnavailable } from '../scheduler/client/connect.js';
import { waitLine } from '../scheduler/client/scheduled.js';
import { TIMED_OUT, within } from '../scheduler/client/timing.js';
import type { Channel } from '../scheduler/client/transport.js';
import { worktreeRoot } from '../scheduler/client/worktree.js';
import { repoId, variantOf } from '../scheduler/contract/units.js';
import { describeWait } from '../scheduler/contract/wait.js';
import { GATE_EXIT, type GateGrant, type GateRequest } from './protocol.js';

export const GATE_WAIT_MS = 3_600_000;

export interface HelperDeps extends ClientDeps {
  repoIdIn: (cwd: string) => string;
  out: (line: string) => void;
  err: (line: string) => void;
}

function resolveHelperDeps(over: Partial<HelperDeps>): HelperDeps {
  const err =
    over.err ??
    ((line: string): void => {
      process.stderr.write(`${line}\n`);
    });
  return {
    ...resolveDeps({ log: err, ...over }),
    repoIdIn: (cwd) =>
      repoId((file, args) => defaultExec(file, file === 'git' ? ['-C', cwd, ...args] : args)),
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err,
    ...Object.fromEntries(Object.entries(over).filter(([, v]) => v !== undefined))
  };
}

async function wait(
  request: GateRequest,
  deps: HelperDeps,
  channel: Channel,
  deadline: number
): Promise<number> {
  const requestId = deps.newId();
  let lastLine: string | null = null;
  const outcome = new Promise<GateGrant | null>((resolve) => {
    channel.onMessage((message) => {
      if (message.type === 'queued' && message.requestId === requestId) {
        const line = waitLine(request.label, describeWait(message.reason));
        if (line !== lastLine) deps.err(line);
        lastLine = line;
      } else if (message.type === 'grant' && message.requestId === requestId) {
        const { grantId, telemetryPath, cores } = message;
        resolve({ grantId, telemetryPath, cores });
      } else if (message.type === 'error') {
        resolve(null);
      }
    });
    channel.onClose(() => resolve(null));
  });

  channel.send({
    type: 'enqueue',
    request: {
      requestId,
      origin: 'direct',
      jobId: null,
      worktree: worktreeRoot(request.cwd),
      units: [
        {
          key: {
            repo: deps.repoIdIn(request.cwd),
            label: request.label,
            variant: variantOf(request.argv)
          },
          cwd: request.cwd,
          command: request.argv.join(' '),
          holds: request.holds
        }
      ]
    }
  });
  channel.send({
    type: 'want',
    requestId,
    unitIndex: 0,
    attempt: 1,
    exclusive: false,
    holderPid: request.holderPid
  });

  const result = await within(outcome, Math.max(0, deadline - deps.now()), deps);
  if (result === TIMED_OUT) {
    channel.send({ type: 'cancel', requestId });
    return GATE_EXIT.timedOut;
  }
  if (result === null) return GATE_EXIT.unavailable;
  deps.out(JSON.stringify(result));
  return GATE_EXIT.granted;
}

export async function runHelper(
  request: GateRequest,
  over: Partial<HelperDeps> = {}
): Promise<number> {
  try {
    const deps = resolveHelperDeps(over);
    const deadline = deps.now() + GATE_WAIT_MS;
    let channel: Channel;
    try {
      channel = (await connectScheduler(deps, { start: true, deadline, onRetiring: deps.err }))
        .channel;
    } catch (error) {
      return error instanceof SchedulerUnavailable && error.kind === 'retiring'
        ? GATE_EXIT.timedOut
        : GATE_EXIT.unavailable;
    }
    try {
      return await wait(request, deps, channel, deadline);
    } finally {
      channel.close();
    }
  } catch {
    return GATE_EXIT.unavailable;
  }
}
