import { describe, expect, it } from 'vitest';
import { underGrant } from './env.js';

describe('underGrant', () => {
  it('lays the grant over the environment', () => {
    const base = { PATH: '/bin', CHREODE_CORES: '12' };
    expect(underGrant(base, { CHREODE_GRANT: 'g1', CHREODE_CORES: '5' })).toEqual({
      PATH: '/bin',
      CHREODE_GRANT: 'g1',
      CHREODE_CORES: '5'
    });
    expect(base.CHREODE_CORES).toBe('12');
  });

  it('drops an earlier allowance under a grant that has none', () => {
    expect(underGrant({ CHREODE_CORES: '12' }, { CHREODE_GRANT: 'g1' })).toEqual({
      CHREODE_GRANT: 'g1'
    });
  });

  it('keeps the inherited allowance when the grant adds nothing', () => {
    expect(underGrant({ CHREODE_GRANT: 'outer', CHREODE_CORES: '3' }, {})).toEqual({
      CHREODE_GRANT: 'outer',
      CHREODE_CORES: '3'
    });
  });
});
