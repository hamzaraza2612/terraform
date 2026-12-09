// Test helper: run the real orchestrator code (claimAndLaunch) N times concurrently.
// Usage: tsx orchestrate.ts <n>   (config from env, see runner-orchestrator.ts)
import { claimAndLaunch, configFromEnv } from '../../apps/api/src/runner-orchestrator.ts';
const n = Number(process.argv[2] ?? 1);
const c = configFromEnv();
c.limits.graceMin = Number(process.env.JOB_GRACE_MIN ?? 2);
Promise.all(Array.from({ length: n }, () => claimAndLaunch(c).catch(e => String(e)))).then(out => console.log(JSON.stringify(out)));
