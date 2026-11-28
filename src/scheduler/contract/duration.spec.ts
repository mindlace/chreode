import { describe, expect, it } from 'vitest';
import { parseDuration } from './duration.js';

describe('parseDuration', () => {
  it.each([
    ['45s', 45_000],
    ['5m', 300_000],
    ['2h', 7_200_000],
    ['1d', 86_400_000],
    ['0s', 0]
  ])('%s is %d ms', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(['', '5', 'm', '1.5h', '-5m', '5 m', ' 5m', '5M', '5ms', 'soon'])(
    'rejects %j, quoting it',
    (text) => {
      expect(() => parseDuration(text)).toThrow(`invalid duration "${text}"`);
    }
  );
});
