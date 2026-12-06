import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, withOrg } from '../db.js';
import { HttpError } from '../auth.js';
import { verifyRunnerToken } from '../keys.js';
import { appendLogs, buildJob, finishRun } from '../runs.js';

// Managed runner tasks (one ECS task per run) use a token that names exactly one run.
async function runOf(req: FastifyRequest): Promise<{ runId: string; orgId: string }> {
  const h = req.headers.authorization ?? '';
  const runId = h.startsWith('Bearer ') ? await verifyRunnerToken(h.slice(7)) : null;
  if (!runId) throw new HttpError(401, 'unauthenticated', 'Runner token required');
  const r = await one('SELECT run_org($1) AS org_id', [runId]);
  if (!r?.org_id) throw new HttpError(409, 'not_running', 'This run is not running');
  return { runId, orgId: r.org_id };
}

export default async function routes(app: FastifyInstance) {
  app.get('/api/runner/job', async (req) => {
    const { runId, orgId } = await runOf(req);
    return { job: await withOrg(orgId, tx => buildJob(tx, runId)) };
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
