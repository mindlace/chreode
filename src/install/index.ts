import type { CommandFn, InstallFlags } from '../scheduler/contract/index.js';

export type { InstallDeps } from './deps.js';
export { planWrap } from './plan-wrap.js';
export { planHookInstall } from './plan-hooks.js';

export { wrapScriptsCommand } from './wrap-scripts.js';

export { hookInstallCommand } from './hook-install.js';

export const installCommand: CommandFn<InstallFlags> = () => {
  throw new Error('not implemented: installCommand');
};
