import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** One step's output, held in a temporary file until the step ends. */
export interface KeptOutput {
  path: string;
  /** What the step writes to. */
  fd: number;
  /** Writes everything kept, ended by a newline. Never throws for a file it cannot read. */
  print(write: (chunk: Uint8Array) => void): void;
  /** Deletes the file. */
  discard(): void;
}

const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 10;

/** Opens the file that keeps a step's output; null when there can be none, in which case the
 *  output goes straight through. */
export function keepOutput(label: string, dir: string = tmpdir()): KeptOutput | null {
  const name = label.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);
  const path = join(dir, `chreode-${name}-${randomBytes(6).toString('hex')}.log`);
  let fd: number;
  try {
    fd = openSync(path, 'ax+', 0o600);
  } catch {
    return null;
  }
  return {
    path,
    fd,
    print(write) {
      let at = 0;
      let last = NEWLINE;
      try {
        for (;;) {
          // A new buffer each time: a stream may still hold the one before.
          const chunk = Buffer.alloc(CHUNK_BYTES);
          const size = readSync(fd, chunk, 0, CHUNK_BYTES, at);
          if (size === 0) break;
          write(chunk.subarray(0, size));
          at += size;
          last = chunk[size - 1] as number;
        }
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        write(Buffer.from(`\n[chreode] the rest of the output could not be read: ${why}`));
        last = 0;
      }
      if (last !== NEWLINE) write(Buffer.from('\n'));
    },
    discard() {
      try {
        closeSync(fd);
        rmSync(path, { force: true });
      } catch {
        // a temporary file left behind is no reason to fail the step
      }
    }
  };
}
