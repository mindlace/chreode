import { describe, expect, it } from 'vitest';
import { lineDecoder, MAX_LINE_BYTES } from './framing.js';

describe('lineDecoder', () => {
  it('joins a line split inside a multi-byte character', () => {
    const lines: string[] = [];
    const push = lineDecoder(
      (l) => lines.push(l),
      () => {}
    );
    const bytes = Buffer.from('{"a":"é"}\n{"b":1}\n\n{"c"');
    push(bytes.subarray(0, 7));
    push(bytes.subarray(7));
    expect(lines).toEqual(['{"a":"é"}', '{"b":1}']);
  });

  it('reports one overflow for a line that never ends, then drops everything', () => {
    const lines: string[] = [];
    let overflows = 0;
    const push = lineDecoder(
      (l) => lines.push(l),
      () => {
        overflows += 1;
      }
    );
    push(Buffer.alloc(MAX_LINE_BYTES, 0x61));
    push(Buffer.from('a'));
    push(Buffer.from('\n{"ok":1}\n'));
    expect(overflows).toBe(1);
    expect(lines).toEqual([]);
  });
});
