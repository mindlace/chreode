// src/jobs/runner.fixture.ts — started only by runner.real.spec.ts
import { runShell } from '../run/exec.js';
import { runJob } from './index.js';

process.exitCode = await runJob(process.argv[2] ?? '', async (argv, _env, ctx) => {
  ctx.onWait('fixture waiting');
  console.log(`fixture ran ${argv.slice(2).join(' ')}`);
  ctx.onWait(null);
  if (argv.includes('cancel-itself')) {
    // Ends only when the cancel reaches its process group.
    await runShell('tail -f /dev/null', process.env, () => ctx.cancel('the fixture asked'));
  }
  return 0;
});
