// Usage: node once.mjs <marker>
// The first run creates the marker and fails; every later run passes.
import { existsSync, writeFileSync } from 'node:fs';

const marker = process.argv[2];
if (existsSync(marker)) {
  process.exit(0);
}
writeFileSync(marker, '');
console.log('first attempt fails on purpose');
process.exit(1);
