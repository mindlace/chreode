import { describe, expect, it } from 'vitest';
import { fakePolicy } from '../contract/fakes.js';
import { choosePolicy, readPolicyFile } from './startup.js';

function enoent(): Error {
  return Object.assign(new Error('no such file'), { code: 'ENOENT' });
}

describe('startup helpers', () => {
  it('falls back to fit-fifo for an unknown policy name and reports it', () => {
    const errors: string[] = [];
    const fifo = fakePolicy(() => ({}));
    const get = (name: string) => {
      if (name !== 'fit-fifo') throw new Error('unknown');
      return fifo;
    };
    expect(choosePolicy({ policy: 'nope' }, get, (m) => errors.push(m))).toBe(fifo);
    expect(errors).toEqual([expect.stringMatching(/^\[chreode\] .*nope/)]);
  });

  it('reads a missing policy file as empty without a report', () => {
    const errors: string[] = [];
    const file = readPolicyFile(
      () => {
        throw enoent();
      },
      (m) => errors.push(m)
    );
    expect(file).toEqual({});
    expect(errors).toEqual([]);
  });

  it('reports a read error other than a missing file', () => {
    const errors: string[] = [];
    const file = readPolicyFile(
      () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
      (m) => errors.push(m)
    );
    expect(file).toEqual({});
    expect(errors).toEqual([expect.stringMatching(/^\[chreode\] /)]);
  });

  it('reports a policy file that does not parse and ignores it', () => {
    for (const text of ['{', '[1]']) {
      const errors: string[] = [];
      expect(
        readPolicyFile(
          () => text,
          (m) => errors.push(m)
        )
      ).toEqual({});
      expect(errors).toEqual([expect.stringMatching(/^\[chreode\] /)]);
    }
  });

  it('returns the file policy and params unchanged', () => {
    const text = JSON.stringify({ policy: 'fit-fifo', params: { memFraction: 0.5 } });
    expect(
      readPolicyFile(
        () => text,
        () => {}
      )
    ).toEqual({
      policy: 'fit-fifo',
      params: { memFraction: 0.5 }
    });
  });

  it('defaults the policy name to fit-fifo', () => {
    const errors: string[] = [];
    const asked: string[] = [];
    const fifo = fakePolicy(() => ({}));
    const get = (name: string) => {
      asked.push(name);
      return fifo;
    };
    expect(choosePolicy({}, get, (m) => errors.push(m))).toBe(fifo);
    expect(asked).toEqual(['fit-fifo']);
    expect(errors).toEqual([]);
  });
});
