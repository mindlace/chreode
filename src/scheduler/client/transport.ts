import { createConnection } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import type { ClientMessage, SchedulerMessage } from '../contract/protocol.js';

export interface Channel {
  send(message: ClientMessage): void;
  onMessage(fn: (message: SchedulerMessage) => void): void;
  onClose(fn: () => void): void;
  close(): void;
}

export interface Transport {
  connect(socketPath: string): Promise<Channel>;
}

export interface SocketLike {
  write(data: string): unknown;
  /** Destroys the socket once its pending writes are flushed, without waiting for the peer. */
  destroySoon(): unknown;
  on(event: 'data', fn: (chunk: Buffer) => void): unknown;
  on(event: 'close', fn: () => void): unknown;
  on(event: 'error', fn: (err: Error) => void): unknown;
  on(event: 'connect', fn: () => void): unknown;
}

function makeChannel(socket: SocketLike): Channel {
  const messageListeners: Array<(message: SchedulerMessage) => void> = [];
  const closeListeners: Array<() => void> = [];
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let closed = false;

  const finish = (): void => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) fn();
  };

  const dispatch = (line: string): void => {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const message = parsed as SchedulerMessage;
    for (const fn of messageListeners) fn(message);
  };

  socket.on('data', (chunk) => {
    pending += decoder.write(chunk);
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      dispatch(line);
      newline = pending.indexOf('\n');
    }
  });
  socket.on('error', finish);
  socket.on('close', finish);

  return {
    send(message) {
      socket.write(`${JSON.stringify(message)}\n`);
    },
    onMessage(fn) {
      messageListeners.push(fn);
    },
    onClose(fn) {
      closeListeners.push(fn);
    },
    close() {
      if (closed) return;
      socket.destroySoon();
      finish();
    }
  };
}

export function socketTransport(
  open: (socketPath: string) => SocketLike = (socketPath) => createConnection(socketPath)
): Transport {
  return {
    connect(socketPath) {
      return new Promise<Channel>((resolve, reject) => {
        const socket = open(socketPath);
        let connected = false;
        socket.on('error', (err) => {
          if (!connected) reject(err);
        });
        socket.on('connect', () => {
          connected = true;
          resolve(makeChannel(socket));
        });
      });
    }
  };
}
