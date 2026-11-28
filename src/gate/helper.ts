import { runHelper } from './helper-run.js';
import { GATE_EXIT, type GateRequest } from './protocol.js';

function parse(text: string | undefined): GateRequest | null {
  if (text === undefined) return null;
  try {
    return JSON.parse(text) as GateRequest;
  } catch {
    return null;
  }
}

const request = parse(process.argv[2]);
process.exit(request === null ? GATE_EXIT.unavailable : await runHelper(request));
