import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const built = new URL('./dist/gate/index.js', import.meta.url);
if (existsSync(built)) {
  const { gate } = (await import(built.href)) as typeof import('./src/gate/index.js');
  gate({ label: 'test' });
}

export default defineConfig({
  test: {
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    expect: { requireAssertions: true }
  }
});
