// Usage: node block.mjs <release-socket> <name>
// Connects to the test's release socket and writes its name on one line, prints
// `blocked <name>`, then waits for one line holding an exit code and exits with it.
// Exits 1 when it cannot connect, and when the connection ends or fails before
// the line arrives. No timer and no file watch: the connection is what wakes it.
import { createConnection } from 'node:net';

const [path, name] = process.argv.slice(2);
let buffer = '';
let released = false;

const socket = createConnection(path);
socket.setEncoding('utf8');
socket.on('connect', () => {
  socket.write(`${name}\n`);
  console.log(`blocked ${name}`);
});
socket.on('data', (chunk) => {
  buffer += chunk;
  const end = buffer.indexOf('\n');
  if (end < 0 || released) return;
  released = true;
  process.exitCode = Number(buffer.slice(0, end));
  socket.destroy();
});
// Every failure, refused connection included, ends in `close`.
socket.on('error', () => {});
socket.on('close', () => {
  if (!released) process.exitCode = 1;
});
