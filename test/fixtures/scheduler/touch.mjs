// Usage: node touch.mjs <path>
import { existsSync, writeFileSync } from 'node:fs';

writeFileSync(
  process.argv[2],
  JSON.stringify({
    pid: process.pid,
    ppid: process.ppid,
    lock: existsSync(process.env.LOCK_PROBE ?? '')
  })
);
