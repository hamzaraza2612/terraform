#!/usr/bin/env node
// Bunyaad self-hosted runner. Runs inside the customer's network and only makes outbound HTTPS calls.
//   BUNYAAD_URL=https://app.example.com BUNYAAD_AGENT_TOKEN=bny_agent_... node dist/agent.js
// Cloud credentials come from wherever this machine already gets them (instance role, workload identity, env).
import { hostname } from 'node:os';
import { execute } from './runner/execute.js';

const URL_ = (process.env.BUNYAAD_URL ?? '').replace(/\/$/, '');
const TOKEN = process.env.BUNYAAD_AGENT_TOKEN ?? '';
const NAME = (process.env.BUNYAAD_AGENT_NAME ?? hostname()).replace(/[^\w.-]/g, '-').slice(0, 80);
if (!URL_ || !TOKEN.startsWith('bny_agent_')) { console.error('Set BUNYAAD_URL and BUNYAAD_AGENT_TOKEN'); process.exit(1); }

const api = (path: string, body: object) => fetch(`${URL_}${path}`, {
  method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function loop() {
  console.log(`Bunyaad agent ${NAME} polling ${URL_}`);
  for (;;) {
    try {
      const r = await api('/api/agent/jobs/next', { name: NAME });
      if (r.status === 204) { await new Promise(s => setTimeout(s, 5000)); continue; }
      if (!r.ok) throw new Error(`poll failed ${r.status}`);
      const { job } = await r.json() as any;
      let buf: string[] = [];
      const flush = async () => { const b = buf; buf = []; if (b.length) await api(`/api/agent/runs/${job.run_id}/logs`, { name: NAME, lines: b }); };
      const t = setInterval(() => flush().catch(() => {}), 1000);
      // On the agent the customer's own credentials are used, so the OIDC token is dropped unless roles are configured.
      const res = await execute(job, { mode: (process.env.RUNNER_MODE as any) ?? 'local', image: process.env.RUNNER_IMAGE ?? 'ghcr.io/opentofu/opentofu:1.10',
        tofuBin: process.env.TOFU_BIN ?? 'tofu', workRoot: process.env.RUNNER_WORKDIR ?? '/tmp/bunyaad-agent', timeoutMin: 60 }, l => buf.push(l));
      clearInterval(t); await flush();
      if (res.plan) await api(`/api/agent/runs/${job.run_id}/plan`, { name: NAME, plan: res.plan.toString('base64') });
      else await api(`/api/agent/runs/${job.run_id}/finish`, { name: NAME, ...res });
    } catch (e) { console.error((e as Error).message); await new Promise(s => setTimeout(s, 10000)); }
  }
}
loop();
