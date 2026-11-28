import type {
  CommandFn,
  HookInstallFlags,
  HookPlan,
  InstallFlags,
  WrapScriptsFlags
} from '../scheduler/contract/index.js';

export { planWrap } from './plan-wrap.js';

export function planHookInstall(_settings: Readonly<Record<string, unknown>>): HookPlan {
  throw new Error('not implemented: planHookInstall');
}

export const wrapScriptsCommand: CommandFn<WrapScriptsFlags> = () => {
  throw new Error('not implemented: wrapScriptsCommand');
};

export const hookInstallCommand: CommandFn<HookInstallFlags> = () => {
  throw new Error('not implemented: hookInstallCommand');
};

export const installCommand: CommandFn<InstallFlags> = () => {
  throw new Error('not implemented: installCommand');
};
