import path from 'node:path';
import type { JobRecord } from '../scheduler/contract/index.js';
import type { JobsDeps } from './deps.js';
import { jobDir, readNumberFile } from './store.js';

/** How often a watcher says it is there. */
export const WATCH_TOUCH_MS = 1_000;
/** How often the runner asks whether its job is still wanted. */
export const WANTED_POLL_MS = 2_000;
/** A watcher silent for longer than this may have gone. */
export const WATCHED_STALE_MS = 10_000;
/** Polls in a row that must find it silent, so that a waking laptop's watcher can touch first. */
export const UNWATCHED_POLLS = 3;
/** Polls in a row that must find changed files. */
export const DIRTY_POLLS = 2;
/** How long an unwatched `run` job may wait for its grant. */
export const UNWATCHED_RUN_MS = 5 * 60_000;

/** The job directory's file that holds the time a watcher was last there. */
const WATCHED_FILE = 'watched';

/** Says that somebody is watching the job. Never fails a watch. */
export function touchWatched(deps: JobsDeps, id: string): void {
  try {
    deps.fs.writeFileSync(path.join(jobDir(deps, id), WATCHED_FILE), String(deps.now()));
  } catch {
    // a watch that cannot be recorded still watches
  }
}

export interface WantedCheck {
  /** The commit under test, or null when none is. */
  testing(head: string | null): void;
  /** One look at the job; calls `cancel` when nobody wants it. Any doubt cancels nothing. */
  poll(): void;
}

export function wantedCheck(
  deps: JobsDeps,
  job: Pick<JobRecord, 'id' | 'kind' | 'cwd'>,
  /** Whether the job is waiting for a grant right now. */
  waiting: () => boolean,
  cancel: (why: string) => void
): WantedCheck {
  let head: string | null = null;
  let silentPolls = 0;
  let dirtyPolls = 0;

  /** Git's answer, or null when it gave none. */
  const git = (args: readonly string[]): string | null => {
    try {
      return deps.git(job.cwd, args).trim();
    } catch {
      return null;
    }
  };

  const pollCommit = (testing: string, unwatched: boolean): void => {
    const now = git(['rev-parse', 'HEAD']);
    if (now === null || !/^[0-9a-f]{40,}$/.test(now)) {
      dirtyPolls = 0;
      return;
    }
    if (now !== testing) {
      cancel(`HEAD moved to ${now.slice(0, 7)}`);
      return;
    }
    // No optional locks: a poll must never make somebody's own git command fail on index.lock.
    const changed =
      unwatched &&
      Boolean(git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']));
    dirtyPolls = changed ? dirtyPolls + 1 : 0;
    if (dirtyPolls >= DIRTY_POLLS) cancel('nobody is watching and files have changed');
  };

  return {
    testing(next) {
      head = next;
      dirtyPolls = 0;
    },
    poll() {
      // No file, or one caught half written, says nothing about who is watching.
      const seen = readNumberFile(deps, job.id, WATCHED_FILE);
      const silentMs = seen === null ? 0 : deps.now() - seen;
      silentPolls = silentMs > WATCHED_STALE_MS ? silentPolls + 1 : 0;
      const unwatched = silentPolls >= UNWATCHED_POLLS;
      if (job.kind === 'run') {
        if (unwatched && silentMs >= UNWATCHED_RUN_MS && waiting()) {
          cancel('nobody is waiting for it');
        }
      } else if (head !== null) {
        pollCommit(head, unwatched);
      }
    }
  };
}
