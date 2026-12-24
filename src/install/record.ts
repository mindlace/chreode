import { join } from 'node:path';
import { FINDINGS_FILE, formatFindings } from '../packages/findings.js';
import { LOCKFILE, LockfileError, parseLockfile } from '../packages/lockfile.js';
import type { InstallDeps } from './deps.js';

const IGNORE = '.prettierignore';

/** True when the repo formats with prettier, which would otherwise check the findings file. */
function usesPrettier(packageJson: string | null): boolean {
  try {
    const doc = JSON.parse(packageJson ?? '{}') as Record<string, Record<string, unknown>>;
    return doc.dependencies?.prettier !== undefined || doc.devDependencies?.prettier !== undefined;
  } catch {
    return false;
  }
}

/** Turn recording on: create the findings file, and keep prettier off it. False when the
 *  repo's lockfile is not one recording can use, in which case nothing is written. */
export async function recordInstall(
  flags: { dryRun?: boolean },
  d: Pick<InstallDeps, 'root' | 'readFile' | 'writeFile' | 'log'>
): Promise<boolean> {
  const root = await d.root();
  const lock = await d.readFile(join(root, LOCKFILE));
  if (lock === null) return false;
  try {
    parseLockfile(lock);
  } catch (err) {
    if (!(err instanceof LockfileError)) throw err;
    d.log(`[chreode] not recording the packages steps use: ${err.message}`);
    return false;
  }
  const put = async (name: string, text: string, what: string): Promise<void> => {
    d.log(`[chreode] ${name}: ${flags.dryRun === true ? 'would ' : ''}${what}`);
    if (flags.dryRun !== true) await d.writeFile(join(root, name), text);
  };

  if ((await d.readFile(join(root, FINDINGS_FILE))) === null) {
    await put(FINDINGS_FILE, formatFindings({}), 'create, for signoff to record packages in');
  }
  const ignore = await d.readFile(join(root, IGNORE));
  const formatted = ignore !== null || usesPrettier(await d.readFile(join(root, 'package.json')));
  if (formatted && !(ignore ?? '').split(/\r?\n/).includes(FINDINGS_FILE)) {
    const start = ignore === null || ignore === '' || ignore.endsWith('\n') ? '' : '\n';
    await put(IGNORE, `${ignore ?? ''}${start}${FINDINGS_FILE}\n`, `add ${FINDINGS_FILE}`);
  }
  return true;
}
