// src/jobs/runner.fixture.ts — started only by runner.real.spec.ts
import { runJob } from './index.js';

process.exitCode = await runJob(process.argv[2] ?? '', async (argv, _env, ctx) => {
  ctx.onWait('fixture waiting');
  console.log(`fixture ran ${argv.slice(2).join(' ')}`);
  ctx.onWait(null);
  return 0;
});
