import { startDaemon } from './daemon/index.js';

process.exitCode = await startDaemon(process.env);
