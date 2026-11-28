import type { Policy } from '../contract/index.js';
import { fitFifo } from './fit-fifo.js';

const POLICIES: Policy[] = [fitFifo];
const registry = new Map<string, Policy>(POLICIES.map((policy) => [policy.name, policy]));

export function getPolicy(name: string): Policy {
  const policy = registry.get(name);
  if (!policy) {
    throw new Error(`unknown policy '${name}'; known policies: ${[...registry.keys()].join(', ')}`);
  }
  return policy;
}
