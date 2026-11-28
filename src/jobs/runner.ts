import { main } from '../cli.js';
import { runJob } from './index.js';

process.exitCode = await runJob(process.argv[2] as string, main);
