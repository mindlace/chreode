import type { Policy, PolicyFile } from '../contract/index.js';

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function readPolicyFile(read: () => string, error: (m: string) => void): PolicyFile {
  let text: string;
  try {
    text = read();
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return {};
    error(`[chreode] scheduler: cannot read policy file, ignoring it: ${describe(err)}`);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    error(`[chreode] scheduler: policy file is not JSON, ignoring it: ${describe(err)}`);
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    error('[chreode] scheduler: policy file is not a JSON object, ignoring it');
    return {};
  }
  return parsed as PolicyFile;
}

const DEFAULT_POLICY = 'throughput';

export function choosePolicy(
  file: PolicyFile,
  get: (name: string) => Policy,
  error: (m: string) => void
): Policy {
  const name = file.policy ?? DEFAULT_POLICY;
  try {
    return get(name);
  } catch (err) {
    error(
      `[chreode] scheduler: policy '${name}' unavailable, using ${DEFAULT_POLICY}: ${describe(err)}`
    );
    return get(DEFAULT_POLICY);
  }
}
