import { describe, expect, it } from 'vitest';
import { isOlder } from './version.js';

describe('isOlder', () => {
  it.each([
    ['1.0.0', '1.0.1', true],
    ['1.0.9', '1.0.10', true],
    ['0.9.9', '1.0.0', true],
    ['1.0.1', '1.0.1', false],
    ['1.0.1', '1.0.0', false],
    ['1.1.0', '1.0.9', false],
    ['1.0.0', '0.0.0', false]
  ])('%s is older than %s: %s', (a, b, expected) => {
    expect(isOlder(a, b)).toBe(expected);
  });

  it('says no when either version is not three plain numbers', () => {
    expect(isOlder('1.0.0-beta.1', '1.0.0')).toBe(false);
    expect(isOlder('1.0.0', '2.0.0-beta.1')).toBe(false);
    expect(isOlder('test', '1.0.0')).toBe(false);
  });
});
