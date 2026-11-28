import type {
  History,
  LogWriter,
  MachineInfo,
  Policy,
  Probe,
  SchedulerMessage,
  SchedulerPaths,
  TelemetryRecord
} from '../contract/index.js';

export interface DaemonDeps {
  paths: SchedulerPaths;
  machine: MachineInfo;
  policy: Policy;
  params: Record<string, number>;
  probe: Probe;
  log: LogWriter;
  loadHistory: () => History;
  readTelemetry: (path: string) => TelemetryRecord[];
  removeFile: (path: string) => void;
  pidAlive: (pid: number) => boolean;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => { cancel(): void };
  newId: () => string;
  chreodeVersion: string;
  error: (m: string) => void;
}

export interface Connection {
  send(message: SchedulerMessage): void;
  close(): void;
}

export interface Core {
  connect(conn: Connection): { receive(message: unknown): void; closed(): void };
  ready(history: History): void;
  tick(): Promise<void>;
  retire(): void;
  idleSince(): number | null;
  stop(reason: 'idle' | 'retired' | 'signal'): Promise<void>;
  stopped: Promise<'idle' | 'retired' | 'signal'>;
}
