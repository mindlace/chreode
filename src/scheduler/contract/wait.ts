import type { WaitReason } from './protocol.js';

const gb = (bytes: number): string => (bytes / 1e9).toFixed(1);

export function describeWait(reason: WaitReason): string {
  switch (reason.kind) {
    case 'ahead':
      return `waiting behind ${reason.units} other unit(s)`;
    case 'no-room':
      return `waiting for memory: needs ${gb(reason.neededBytes)} GB, ${gb(reason.freeBytes)} GB free`;
    case 'no-cores':
      return `waiting for CPU: needs ${reason.neededCores.toFixed(1)} cores, ${reason.freeCores.toFixed(1)} free`;
    case 'ceiling':
      return `waiting: ${reason.running} units already running (limit ${reason.max})`;
    case 'holds':
      return `waiting for ${reason.resource}, held by ${reason.heldBy.label} in ${reason.heldBy.repo}`;
    case 'exclusive':
      return reason.role === 'self'
        ? `waiting for ${reason.running} running unit(s) to finish, to run alone`
        : 'waiting while another unit runs alone';
    case 'brake':
      return `waiting for the machine to recover (${reason.signals.join(', ')})`;
    case 'settling':
      return 'waiting for the machine to settle';
  }
}
