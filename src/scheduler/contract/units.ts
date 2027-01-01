import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import type { Exec } from '../../run/exec.js';

export type Origin = 'signoff' | 'check' | 'run' | 'direct' | 'burn-in';

export interface UnitKey {
  repo: string;
  label: string;
  variant: string;
}

export interface UnitSpec {
  key: UnitKey;
  cwd: string;
  command: string;
}

export interface RequestSpec {
  requestId: string;
  origin: Origin;
  jobId: string | null;
  units: UnitSpec[];
  /** The root of the worktree it was asked from, which shares the machine; absent from an older client. */
  worktree?: string;
  /** Its units are steps of a signoff or check, which may be stopped and run again when memory
   *  runs out; absent for any other command and from an older client. */
  mayRequeue?: boolean;
}

const SCHEME_AND_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;

/**
 * The last two parts of a remote URL or local path, read from its end; null when it has fewer
 * than two. `.` and `..` are never parts.
 */
function ownerAndName(url: string): string | null {
  let rest = url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const authority = SCHEME_AND_AUTHORITY.exec(rest);
  if (authority) rest = rest.slice(authority[0].length);
  else if (!rest.startsWith('/') && rest.includes(':')) rest = rest.slice(rest.indexOf(':') + 1);
  const parts = rest.split('/').filter((part) => part !== '' && part !== '.' && part !== '..');
  return parts.length < 2 ? null : parts.slice(-2).join('/');
}

export function repoId(exec: Exec): string {
  try {
    const found = ownerAndName(exec('git', ['remote', 'get-url', 'origin']));
    if (found) return found;
  } catch {
    // no origin: fall back to the checkout's directory name
  }
  try {
    const common = exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    return basename(dirname(common));
  } catch {
    return basename(process.cwd());
  }
}

export function variantOf(argv: readonly string[]): string {
  if (argv.length === 0) return '';
  return createHash('sha1').update(argv.join('\0')).digest('hex').slice(0, 12);
}
