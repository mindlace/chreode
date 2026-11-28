// Usage: node block.mjs <release-path> [exit-code]
// Prints `ready`, then exits with exit-code (default 0) once release-path exists.
// Exits 1 when the directory of release-path no longer exists. No timer: a
// directory watch is the only thing that wakes it.
import { existsSync, watch } from 'node:fs';
import { dirname } from 'node:path';

const release = process.argv[2];
const code = Number(process.argv[3] ?? 0);
const dir = dirname(release);

function check() {
  if (existsSync(release)) process.exit(code);
  if (!existsSync(dir)) process.exit(1);
}

try {
  watch(dir, check);
} catch {
  process.exit(1);
}
console.log('ready');
check();
