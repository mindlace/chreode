export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Logs `lead` + the error's message, one `[chreode] `-prefixed log call per line. */
export function logError(log: (line: string) => void, lead: string, error: unknown): void {
  for (const line of `${lead}${messageOf(error)}`.split(/\r?\n/)) log(`[chreode] ${line}`);
}
