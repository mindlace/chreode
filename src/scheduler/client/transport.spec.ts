import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { SchedulerMessage } from '../contract/protocol.js';
import { socketTransport, type SocketLike } from './transport.js';

class FakeSocket extends EventEmitter {
  written: string[] = [];
  destroyedSoon = 0;
  write(data: string): boolean {
    this.written.push(data);
    return true;
  }
  destroySoon(): void {
    this.destroyedSoon++;
  }
}

function setup() {
  const socket = new FakeSocket();
  const opened: string[] = [];
  const transport = socketTransport((path) => {
    opened.push(path);
    return socket as unknown as SocketLike;
  });
  return { socket, opened, transport };
}

async function connected() {
  const { socket, transport, opened } = setup();
  const connecting = transport.connect('/tmp/s.sock');
  socket.emit('connect');
  const channel = await connecting;
  return { socket, channel, opened };
}

describe('socketTransport', () => {
  it('resolves with a channel on connect', async () => {
    const { channel, opened } = await connected();
    expect(opened).toEqual(['/tmp/s.sock']);
    expect(typeof channel.send).toBe('function');
  });

  it.each(['ECONNREFUSED', 'ENOENT'])('rejects when nothing listens (%s)', async (code) => {
    const { socket, transport } = setup();
    const connecting = transport.connect('/tmp/s.sock');
    socket.emit('error', Object.assign(new Error(code), { code }));
    await expect(connecting).rejects.toThrow(code);
  });

  it('sends one JSON object per line', async () => {
    const { socket, channel } = await connected();
    channel.send({ type: 'status' });
    expect(socket.written).toEqual(['{"type":"status"}\n']);
  });

  it('delivers whole messages however the bytes are split', async () => {
    const bytes = Buffer.from(
      '{"type":"error","code":"protocol","message":"café ✓"}\n{"type":"retiring"}\n'
    );
    for (let cut = 1; cut < bytes.length; cut++) {
      const { socket, channel } = await connected();
      const seen: SchedulerMessage[] = [];
      channel.onMessage((m) => seen.push(m));
      socket.emit('data', bytes.subarray(0, cut));
      socket.emit('data', bytes.subarray(cut));
      expect(seen).toEqual([
        { type: 'error', code: 'protocol', message: 'café ✓' },
        { type: 'retiring' }
      ]);
    }
  });

  it('delivers to every registered message listener', async () => {
    const { socket, channel } = await connected();
    const a: SchedulerMessage[] = [];
    const b: SchedulerMessage[] = [];
    channel.onMessage((m) => a.push(m));
    channel.onMessage((m) => b.push(m));
    socket.emit('data', Buffer.from('{"type":"retiring"}\n'));
    expect(a).toEqual([{ type: 'retiring' }]);
    expect(b).toEqual([{ type: 'retiring' }]);
  });

  it('drops a line that is not JSON and keeps reading', async () => {
    const { socket, channel } = await connected();
    const seen: SchedulerMessage[] = [];
    channel.onMessage((m) => seen.push(m));
    socket.emit('data', Buffer.from('not json\n\n{"type":"retiring"}\n'));
    expect(seen).toEqual([{ type: 'retiring' }]);
  });

  it('runs close listeners once when the socket errors and then closes', async () => {
    const { socket, channel } = await connected();
    let closes = 0;
    channel.onClose(() => closes++);
    socket.emit('error', new Error('boom'));
    socket.emit('close');
    expect(closes).toBe(1);
  });

  it('runs close listeners once when the peer closes', async () => {
    const { socket, channel } = await connected();
    let closes = 0;
    channel.onClose(() => closes++);
    channel.onClose(() => closes++);
    socket.emit('close');
    socket.emit('close');
    expect(closes).toBe(2);
  });

  it('close() destroys the socket once its writes are out and runs close listeners once', async () => {
    const { socket, channel } = await connected();
    let closes = 0;
    channel.onClose(() => closes++);
    channel.send({ type: 'cancel', requestId: 'r1' });
    channel.close();
    socket.emit('close');
    channel.close();
    expect(socket.written).toEqual(['{"type":"cancel","requestId":"r1"}\n']);
    expect(socket.destroyedSoon).toBe(1);
    expect(closes).toBe(1);
  });

  it('drops a line that holds JSON but not an object', async () => {
    const { socket, channel } = await connected();
    const seen: SchedulerMessage[] = [];
    channel.onMessage((m) => seen.push(m));
    socket.emit('data', Buffer.from('{"type":"retiring"}\nnull\n5\n"x"\n{"type":"retiring"}\n'));
    expect(seen).toEqual([{ type: 'retiring' }, { type: 'retiring' }]);
  });
});
