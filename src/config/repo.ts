import path from 'node:path';
import { defaultExec } from '../run/exec.js';
import { CONFIG_FILE, loadConfig } from './load.js';
import type { ResolvedConfig } from './types.js';

/** Steps and git commands run from the repo root, whatever directory chreode was started in.
 *  Returns a loader rather than a config: signoff reloads it after a merge. */
export function repoConfigLoader(configFlag: string | undefined): () => Promise<ResolvedConfig> {
  const explicit = configFlag ? path.resolve(configFlag) : null;
  const root = defaultExec('git', ['rev-parse', '--show-toplevel']).trim();
  process.chdir(root);
  const file = explicit ?? path.join(root, CONFIG_FILE);
  return () => loadConfig(file);
}
