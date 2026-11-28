import type { MediatedCommand } from '../config/types.js';

/** The text SessionStart and SubagentStart add; null when nothing is mediated. */
export function sessionContext(mediate: readonly MediatedCommand[]): string | null {
  if (mediate.length === 0) return null;
  return [
    "[chreode] Heavy commands in this repo run through chreode's test queue, so the machine is not overloaded.",
    ...mediate.map((entry) => `Instead of \`${entry.match}\`, use: ${entry.use}`),
    'For any other heavy command, use: npx chreode run -- <command>',
    'To run the steps your changes need without pushing, use: npx chreode check',
    'These behave like any command: the output is printed as it arrives, and the exit status is the result.',
    'Do not tee or redirect the output to keep it. chreode stores it, and `npx chreode wait <job>` prints it again.',
    'If a run says its result is pending, it names a `chreode wait <job>` command. Run that to get the result.'
  ].join('\n');
}
