function parts(version: string): number[] | null {
  return /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : null;
}

/** Whether `a` is an earlier release than `b`; false when either is not three plain numbers. */
export function isOlder(a: string, b: string): boolean {
  const left = parts(a);
  const right = parts(b);
  if (left === null || right === null) return false;
  const at = left.findIndex((n, i) => n !== right[i]);
  return at !== -1 && left[at]! < right[at]!;
}
