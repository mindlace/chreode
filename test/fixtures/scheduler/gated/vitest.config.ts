import { existsSync, watch, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import VitestFlakeReporter from '../../../../src/reporters/vitest.js';

// Driven by test/integration/scheduler.spec.ts.
const built = new URL('../../../../dist/gate/index.js', import.meta.url);
const { gate } = (await import(built.href)) as typeof import('../../../../src/gate/index.js');
gate({ label: 'gated' });

const released = (path: string): Promise<void> =>
  new Promise((done) => {
    const watcher = watch(dirname(path), () => {
      if (!existsSync(path)) return;
      watcher.close();
      done();
    });
    if (existsSync(path)) {
      watcher.close();
      done();
    }
  });
writeFileSync(process.env.GATED_READY!, '');
await released(process.env.GATED_RELEASE!);

export default defineConfig({
  test: {
    name: 'gated',
    root: dirname(fileURLToPath(import.meta.url)),
    include: ['*.fixture.ts'],
    reporters: ['default', new VitestFlakeReporter()]
  }
});
