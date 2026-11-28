import * as nodeFs from 'node:fs';

export interface LogDeps {
  fs: Pick<
    typeof import('node:fs'),
    'appendFileSync' | 'mkdirSync' | 'readdirSync' | 'readFileSync'
  >;
  now: () => number;
  error: (m: string) => void;
}

export function resolveLogDeps(deps: Partial<LogDeps> = {}): LogDeps {
  return {
    fs: deps.fs ?? nodeFs,
    now: deps.now ?? Date.now,
    error: deps.error ?? ((m) => console.error(m))
  };
}

export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}
