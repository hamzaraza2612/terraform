import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, withOrg } from '../db.js';
import { hashToken, seal, unseal } from '../crypto.js';
import { verifyStateToken } from '../keys.js';
import { HttpError } from '../auth.js';
import { audit } from '../audit.js';

// OpenTofu/Terraform "http" state backend, one state per environment, encrypted per org.
//   address        = <url>/api/state/<envId>
//   lock_address   = <url>/api/state/<envId>/lock   (lock_method POST, unlock_method DELETE)
// Credentials: username anything, password = a run's state token, or an API token (bny_...) of a developer+.

async function authorize(req: FastifyRequest, envId: string, write: boolean): Promise<{ orgId: string; who: string }> {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) throw new HttpError(401, 'unauthenticated', 'State needs credentials');
  const pass = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
  if (pass.startsWith('bny_')) {
    const t = await one('SELECT * FROM resolve_api_token($1)', [hashToken(pass)]);
    if (!t || (write && t.role === 'viewer') || t.role === 'billing') throw new HttpError(403, 'forbidden', 'Token cannot use this state');
    const ok = await withOrg(t.org_id, async tx => (await tx.query('SELECT project_id FROM environments WHERE id = $1', [envId])).rows[0]);
    if (!ok || (t.project_id && t.project_id !== ok.project_id)) throw new HttpError(404, 'not_found', 'State not found');
    return { orgId: t.org_id, who: `token:${t.token_id}` };
  }
  const claims = await verifyStateToken(pass);
  if (!claims || claims.env !== envId) throw new HttpError(403, 'forbidden', 'Invalid state credentials');
  return { orgId: claims.org, who: claims.sub };
}

export default async function routes(app: FastifyInstance) {
  const Env = z.object({ envId: z.string().uuid() });

  app.get('/api/state/:envId', async (req, reply) => {
    const { envId } = Env.parse(req.params);
    const a = await authorize(req, envId, false);
    const row = await withOrg(a.orgId, async tx =>
      (await tx.query('SELECT sealed FROM state_versions WHERE environment_id = $1 ORDER BY created_at DESC LIMIT 1', [envId])).rows[0]);
    if (!row) return reply.status(404).send();
    return reply.header('content-type', 'application/json').send(unseal(a.orgId, row.sealed));
  });

  app.post('/api/state/:envId', { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    const { envId } = Env.parse(req.params);
    const a = await authorize(req, envId, true);
    const lockId = (req.query as any).ID as string | undefined;
    const raw = typeof req.body === 'string' ? req.body : (req as any).rawBody ?? JSON.stringify(req.body);
    const state = JSON.parse(raw);
    await withOrg(a.orgId, async tx => {
      const env = (await tx.query('SELECT state_lock FROM environments WHERE id = $1 FOR UPDATE', [envId])).rows[0];
      if (!env) throw new HttpError(404, 'not_found', 'State not found');
      if (env.state_lock && env.state_lock.ID !== lockId) throw new HttpError(409, 'locked', `State is locked by ${env.state_lock.Who ?? 'another run'}`);
      await tx.query('INSERT INTO state_versions (org_id, environment_id, serial, lineage, sealed, run_id) VALUES (app_org(), $1, $2, $3, $4, $5)',
        [envId, Number(state.serial ?? 0), typeof state.lineage === 'string' ? state.lineage : null, seal(a.orgId, raw), a.who.startsWith('run:') ? a.who.slice(4) : null]);
      // keep the last 100 versions per environment
      await tx.query(`DELETE FROM state_versions WHERE environment_id = $1 AND id NOT IN (
        SELECT id FROM state_versions WHERE environment_id = $1 ORDER BY created_at DESC LIMIT 100)`, [envId]);
    });
    return reply.status(200).send();
  });

  app.post('/api/state/:envId/lock', async (req, reply) => {
    const { envId } = Env.parse(req.params);
    const a = await authorize(req, envId, true);
    const info = (req.body ?? {}) as any;
    const res = await withOrg(a.orgId, async tx => {
      const env = (await tx.query('SELECT state_lock FROM environments WHERE id = $1 FOR UPDATE', [envId])).rows[0];
      if (!env) throw new HttpError(404, 'not_found', 'State not found');
      if (env.state_lock && env.state_lock.ID !== info.ID) return { locked: env.state_lock };
      await tx.query('UPDATE environments SET state_lock = $2 WHERE id = $1', [envId, { ...info, Who: info.Who ?? a.who, By: a.who }]);
      return { ok: true };
    });
    if ('locked' in res) return reply.status(423).send(res.locked);
    return reply.status(200).send();
  });

  app.delete('/api/state/:envId/lock', async (req, reply) => {
    const { envId } = Env.parse(req.params);
    const a = await authorize(req, envId, true);
    const info = (req.body ?? {}) as any;
    const force = (req.query as any).force === '1';
    await withOrg(a.orgId, async tx => {
      const env = (await tx.query('SELECT state_lock FROM environments WHERE id = $1 FOR UPDATE', [envId])).rows[0];
      if (!env) throw new HttpError(404, 'not_found', 'State not found');
      if (env.state_lock && info.ID && env.state_lock.ID !== info.ID && !force) throw new HttpError(409, 'locked', 'Lock is held by someone else');
      await tx.query('UPDATE environments SET state_lock = NULL WHERE id = $1', [envId]);
      if (force) await audit(tx, req, 'state.force_unlock', { type: 'environment', id: envId });
    });
    return reply.status(200).send();
  });
}
