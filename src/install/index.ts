import type { MediatedCommand } from '../config/types.js';
import type { analyseScript } from '../hook/index.js';
import type {
  CommandFn,
  HookInstallFlags,
  HookPlan,
  InstallFlags,
  WrapPlan,
  WrapScriptsFlags
} from '../scheduler/contract/index.js';

export function planWrap(
  _scripts: Readonly<Record<string, unknown>>,
  _mediate: readonly MediatedCommand[],
  _analyse: typeof analyseScript
): WrapPlan {
  throw new Error('not implemented: planWrap');
}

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
