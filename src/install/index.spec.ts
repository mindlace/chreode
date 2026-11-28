import { describe, expect, it } from 'vitest';
import { hookInstallCommand } from './hook-install.js';
import * as index from './index.js';
import { installCommand } from './install.js';
import { planHookInstall } from './plan-hooks.js';
import { planWrap } from './plan-wrap.js';
import { wrapScriptsCommand } from './wrap-scripts.js';

describe('src/install/index.ts', () => {
  it('exports the five real functions of S15 and nothing else', () => {
    expect({ ...index }).toEqual({
      planWrap,
      planHookInstall,
      wrapScriptsCommand,
      hookInstallCommand,
      installCommand
    });
  });
});
