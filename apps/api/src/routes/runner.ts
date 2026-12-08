import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, withOrg } from '../db.js';
import { HttpError } from '../auth.js';
import { runnerToken, verifyRunnerToken } from '../keys.js';
import { config } from '../config.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { appendLogs, finishRun, loadJob, MAX_PLAN_BYTES, storePlan } from '../runs.js';

// Managed runner tasks (one ECS task per run) use a token that names exactly one run.
async function runOf(req: FastifyRequest): Promise<{ runId: string; orgId: string }> {
  const h = req.headers.authorization ?? '';
  const runId = h.startsWith('Bearer ') ? await verifyRunnerToken(h.slice(7)) : null;
  if (!runId) throw new HttpError(401, 'unauthenticated', 'Runner token required');
  const r = await one('SELECT run_org($1) AS org_id', [runId]);
  if (!r?.org_id) throw new HttpError(409, 'not_running', 'This run is not running');
  return { runId, orgId: r.org_id };
}

/** Constant-time check of the shared pool secret (pool runners in docker compose). */
function poolAuthorized(req: FastifyRequest): boolean {
  const secret = config.runner.poolSecret;
  const h = req.headers.authorization ?? '';
  if (secret.length < 24 || !h.startsWith('Bearer ')) return false;
  const a = createHash('sha256').update(h.slice(7)).digest(), b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

export default async function routes(app: FastifyInstance) {
  // Pool runners hold only the pool secret. Each claim hands back a token for exactly one run;
  // everything else (job, logs, finish) uses that one-run token, exactly like an ECS task.
  app.post('/api/runner/claim', async (req, reply) => {
    if (!poolAuthorized(req)) throw new HttpError(401, 'unauthenticated', 'Runner pool secret required');
    const { name } = z.object({ name: z.string().max(80).regex(/^[\w.-]+$/) }).parse(req.body ?? {});
    const c = await one('SELECT * FROM claim_run($1, NULL)', [`pool:${name}`]);
    if (!c?.run_id) return reply.status(204).send();
    return { token: await runnerToken(c.run_id, config.runner.timeoutMin + 15) };
  });

  app.get('/api/runner/job', async (req) => {
    const { runId, orgId } = await runOf(req);
    return { job: await loadJob(orgId, runId) };
  });
  // Plan phase of an apply/destroy: the saved plan file. The server reads it itself (plan-file.ts).
  app.post('/api/runner/plan', { bodyLimit: Math.ceil(MAX_PLAN_BYTES * 1.4) }, async (req) => {
    const { runId, orgId } = await runOf(req);
    const b = z.object({ plan: z.string().max(Math.ceil(MAX_PLAN_BYTES * 1.37)) }).parse(req.body);
    return storePlan(orgId, runId, Buffer.from(b.plan, 'base64'));
  });
  app.post('/api/runner/logs', async (req) => {
    const { runId, orgId } = await runOf(req);
    const b = z.object({ lines: z.array(z.string().max(4000)).max(5000) }).parse(req.body);
    await appendLogs(orgId, runId, b.lines);
    return { ok: true };
  });
  app.post('/api/runner/finish', async (req) => {
    const { runId, orgId } = await runOf(req);
    const b = z.object({ ok: z.boolean(), exitCode: z.number().int(),
      summary: z.object({ add: z.number(), change: z.number(), destroy: z.number(), drift: z.boolean().optional(), error: z.string().max(500).optional() }) }).parse(req.body);
    await finishRun(orgId, runId, b);
    return { ok: true };
  });
}
