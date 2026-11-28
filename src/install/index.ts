import type {
  CommandFn,
  HookInstallFlags,
  InstallFlags,
  WrapScriptsFlags
} from '../scheduler/contract/index.js';

export type { InstallDeps } from './deps.js';
export { planWrap } from './plan-wrap.js';
export { planHookInstall } from './plan-hooks.js';

export const wrapScriptsCommand: CommandFn<WrapScriptsFlags> = () => {
  throw new Error('not implemented: wrapScriptsCommand');
};

export const hookInstallCommand: CommandFn<HookInstallFlags> = () => {
  throw new Error('not implemented: hookInstallCommand');
};

export const installCommand: CommandFn<InstallFlags> = () => {
  throw new Error('not implemented: installCommand');
};
