export interface GateRequest {
  label: string;
  holds: string[];
  holderPid: number;
  cwd: string;
  argv: string[];
}

export interface GateGrant {
  grantId: string;
  telemetryPath: string;
  cores?: number;
}

export const GATE_EXIT = { granted: 0, unavailable: 2, timedOut: 3 } as const;
