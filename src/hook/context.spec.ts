import { describe, expect, it } from 'vitest';
import { sessionContext } from './context.js';

const head =
  "[chreode] Heavy commands in this repo run through chreode's test queue, so the machine is not overloaded.";
const tail = [
  'For any other heavy command, use: npx chreode run -- <command>',
  'To run the steps your changes need without pushing, use: npx chreode check',
  'These behave like any command: the output is printed as it arrives, and the exit status is the result.',
  'Do not tee or redirect the output to keep it. chreode stores it, and `npx chreode wait <job>` prints it again.',
  'If a run says its result is pending, it names a `chreode wait <job>` command. Run that to get the result.'
];
const tsc = { match: 'tsc', use: 'npm run typecheck' };
const vitest = { match: 'vitest', use: 'npm run test:unit -- <files>' };

describe('sessionContext', () => {
  it('returns null for an empty list', () => {
    expect(sessionContext([])).toBeNull();
  });

  it('renders one entry', () => {
    expect(sessionContext([tsc])).toBe(
      [head, 'Instead of `tsc`, use: npm run typecheck', ...tail].join('\n')
    );
  });

  it('renders two entries in list order', () => {
    const lines = [
      head,
      'Instead of `tsc`, use: npm run typecheck',
      'Instead of `vitest`, use: npm run test:unit -- <files>',
      ...tail
    ];
    expect(sessionContext([tsc, vitest])).toBe(lines.join('\n'));
    expect(sessionContext([vitest, tsc])).toBe(
      [lines[0], lines[2], lines[1], ...lines.slice(3)].join('\n')
    );
  });
});
