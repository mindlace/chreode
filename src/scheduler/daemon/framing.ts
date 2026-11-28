import { StringDecoder } from 'node:string_decoder';

export const MAX_LINE_BYTES = 1024 * 1024;

/** Splits a byte stream into non-empty lines. An unfinished line longer than MAX_LINE_BYTES
 *  is reported once through onOverflow, after which everything is dropped. */
export function lineDecoder(
  onLine: (line: string) => void,
  onOverflow: () => void
): (chunk: Buffer) => void {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let pendingBytes = 0;
  let dead = false;
  return (chunk) => {
    if (dead) return;
    const text = decoder.write(chunk);
    let start = 0;
    for (let end = text.indexOf('\n', start); end >= 0; end = text.indexOf('\n', start)) {
      const line = pending + text.slice(start, end);
      pending = '';
      pendingBytes = 0;
      start = end + 1;
      if (line !== '') onLine(line);
    }
    const rest = text.slice(start);
    pending += rest;
    pendingBytes += Buffer.byteLength(rest);
    if (pendingBytes > MAX_LINE_BYTES) {
      dead = true;
      pending = '';
      onOverflow();
    }
  };
}
