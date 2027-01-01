import { join, relative } from 'node:path';
import type { CommandFn, InstallFlags } from '../scheduler/contract/index.js';
import { resolveDeps, type InstallDeps } from './deps.js';
import { hookInstallCommand } from './hook-install.js';
import { logError } from './message.js';
import { recordInstall } from './record.js';
import { wrapScriptsCommand } from './wrap-scripts.js';

type PartResult = 'ok' | 'failed' | 'skipped';

const NO_MEDIATE =
  '[chreode] chreode.config.ts has no `mediate` list, so no script is wrapped and the hook refuses nothing.';

const gateLabel = (name: string): string => (name.startsWith('vitest.config.') ? 'unit' : 'e2e');

const noGateLine = (name: string): string =>
  `[chreode] ${name} has no gate. Add: import { gate } from '@mindlace/chreode/gate'; gate({ label: '${gateLabel(name)}' });`;

export const installCommand: CommandFn<InstallFlags, InstallDeps> = async (flags, ctx, deps) => {
  const d = resolveDeps(deps);
  const written: string[] = [];
  const recording: InstallDeps = {
    ...d,
    writeFile: async (path, text) => {
      written.push(path);
      await d.writeFile(path, text);
    }
  };

  async function part(run: () => Promise<number>): Promise<PartResult> {
    try {
      return (await run()) === 0 ? 'ok' : 'failed';
    } catch (error) {
      logError(d.log, '', error);
      return 'failed';
    }
  }

  const wrap = await part(() =>
    wrapScriptsCommand({ dryRun: flags.dryRun, config: flags.config }, ctx, recording)
  );
  const hook = await part(() => hookInstallCommand({ dryRun: flags.dryRun }, ctx, recording));
  let recordable = true;
  const record = await part(async () => {
    recordable = await recordInstall({ dryRun: flags.dryRun }, recording);
    return 0;
  });
  const protect: PartResult =
    flags.protect === false
      ? 'skipped'
      : await part(() =>
          d.protect({ dryRun: flags.dryRun, repo: flags.repo, config: flags.config })
        );

  try {
    const root = await d.root();
    const names = (await d.listDir(root))
      .filter((name) => name.startsWith('vitest.config.') || name.startsWith('playwright.config.'))
      .sort();
    for (const name of names) {
      const text = await d.readFile(join(root, name));
      if (text !== null && !text.includes('gate(')) d.log(noGateLine(name));
    }
  } catch {
    // the gate report never changes the exit code
  }

  try {
    if ((await d.loadMediate(flags.config)).length === 0) d.log(NO_MEDIATE);
  } catch {
    // an unloadable config was already reported by wrap-scripts
  }

  d.log(
    `[chreode] install: wrap-scripts ${wrap}, hook install ${hook}, ` +
      `record ${recordable ? record : 'skipped'}, protect ${protect}`
  );

  if (written.length > 0) {
    const root = await d.root();
    d.log(`[chreode] review and commit: ${written.map((p) => relative(root, p)).join(', ')}`);
  }

  return [wrap, hook, record, protect].includes('failed') ? 1 : 0;
};
