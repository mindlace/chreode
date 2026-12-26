import { underGrant } from '../scheduler/contract/env.js';
import type { Grant, Origin, RequestSpec, Session, UnitSpec } from '../scheduler/contract/index.js';
import type { runShell } from './exec.js';

export interface GrantedDeps {
  openSession: (request: Pick<RequestSpec, 'origin' | 'units'>) => Promise<Session>;
  runShell: typeof runShell;
  now: () => number;
}

/** How a `withGrant` ended: the grant was refused, or the body resolved or rejected under it. */
export type GrantedResult<T> =
  | { kind: 'refused'; error: unknown }
  | { kind: 'resolved'; value: T }
  | { kind: 'rejected'; error: unknown };

/**
 * Open a session for one unit, acquire its grant, and call `body` with a `run` that starts a
 * command through `runShell` under that grant: `env` plus the grant's variables, its pid
 * passed to `Grant.started`. In an `inherited` session the command stays in the caller's
 * process group and is started with a null group; in any other it has its own group, whose
 * id is its pid. `body` may call `run` several times. The grant is released once,
 * as `failed` if the body rejected or any `run` rejected (even one the body caught), otherwise
 * as `passed`; its duration runs from the grant to the body settling, the wait excluded. The
 * session is closed on every path. A rejected `acquire` runs nothing and is returned, not thrown.
 */
export async function withGrant<T>(
  request: { origin: Origin; unit: UnitSpec },
  env: NodeJS.ProcessEnv,
  body: (run: (command: string) => Promise<void>) => Promise<T>,
  deps: GrantedDeps
): Promise<GrantedResult<T>> {
  const session = await deps.openSession({ origin: request.origin, units: [request.unit] });
  // Inside an inherited grant the command stays in the caller's process group (the step's),
  // so a step killed with SIGKILL, which no process can forward, takes the command with it.
  const ownGroup = session.mode !== 'inherited';
  try {
    let grant: Grant;
    try {
      grant = await session.acquire(0);
    } catch (error) {
      return { kind: 'refused', error };
    }
    const began = deps.now();
    let failed = false;
    const run = async (command: string): Promise<void> => {
      try {
        await deps.runShell(
          command,
          underGrant(env, grant.env),
          (pid) => grant.started(pid, ownGroup ? pid : null),
          undefined,
          ownGroup
        );
      } catch (err) {
        failed = true;
        throw err;
      }
    };
    let result: GrantedResult<T>;
    try {
      result = { kind: 'resolved', value: await body(run) };
    } catch (error) {
      failed = true;
      result = { kind: 'rejected', error };
    }
    const durationMs = deps.now() - began;
    await grant.release(
      failed
        ? { state: 'failed', exitCode: null, durationMs }
        : { state: 'passed', exitCode: 0, durationMs }
    );
    return result;
  } finally {
    await session.close();
  }
}
