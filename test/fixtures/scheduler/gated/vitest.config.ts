import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import VitestFlakeReporter from '../../../../src/reporters/vitest.js';

// Driven by test/integration/scheduler.spec.ts.
const built = new URL('../../../../dist/gate/index.js', import.meta.url);
const { gate } = (await import(built.href)) as typeof import('../../../../src/gate/index.js');
gate({ label: 'gated' });

// Blocks as block.mjs does, with the release socket and name from the environment:
// resolves with the exit code the test writes, and exits 1 when the connection
// cannot be made or ends before that line. No timer and no file watch.
const released = (path: string, name: string): Promise<number> =>
  new Promise((done) => {
    let buffer = '';
    let code: number | undefined;
    const socket = createConnection(path);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${name}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0 || code !== undefined) return;
      code = Number(buffer.slice(0, end));
      socket.destroy();
      done(code);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (code === undefined) process.exit(1);
    });
  });
const code = await released(process.env.RELEASE!, process.env.RELEASE_NAME!);
if (code !== 0) process.exit(code);

export default defineConfig({
  // Vite's cache goes to the sandbox, not into the checkout.
  cacheDir: process.env.GATED_CACHE_DIR,
  test: {
    name: 'gated',
    root: dirname(fileURLToPath(import.meta.url)),
    include: ['*.fixture.ts'],
    reporters: ['default', new VitestFlakeReporter()]
  }
});
