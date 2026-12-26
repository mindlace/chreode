import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const built = new URL('./dist/gate/index.js', import.meta.url);
let maxWorkers: number | undefined;
if (existsSync(built)) {
  const { gate, workers } = (await import(built.href)) as typeof import('./src/gate/index.js');
  gate({ label: 'test' });
  // A dist built before `workers` existed lacks it.
  maxWorkers = workers?.(12);
}

export default defineConfig({
  test: {
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    expect: { requireAssertions: true },
    ...(maxWorkers === undefined ? {} : { maxWorkers })
  }
});
