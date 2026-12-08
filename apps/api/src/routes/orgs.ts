import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { one, q, withOrg } from '../db.js';
import { hashToken, newToken } from '../crypto.js';
import { HttpError, requireOrg, requireUser, type Role } from '../auth.js';
import { audit } from '../audit.js';
import { sendEmail } from '../email.js';
import { has, planOf, PLANS, COMPETITORS, LimitError } from '../plans.js';
import { slugify, me } from './auth.js';

const RoleZ = z.enum(['owner', 'admin', 'developer', 'viewer', 'billing']);

export async function usageThisMonth(tx: any, metric: string): Promise<number> {
  const r = await tx.query(`SELECT coalesce(sum(value),0)::bigint AS n FROM usage_daily WHERE metric = $1 AND day >= date_trunc('month', current_date)`, [metric]);
  return Number(r.rows[0].n);
}

export default async function routes(app: FastifyInstance) {
  app.get('/api/plans', async () => ({ plans: Object.values(PLANS), competitors: COMPETITORS }));

  app.post('/api/orgs', async (req) => {
    const p = await requireUser(req);
    if (p.kind !== 'session') throw new HttpError(403, 'forbidden', 'Create organizations from the web app');
    const b = z.object({ name: z.string().trim().min(2).max(80) }).parse(req.body);
    let id: string | undefined;
    for (let i = 0; i < 5 && !id; i++) {
      const slug = slugify(b.name) + (i ? '-' + newToken().slice(0, 4).toLowerCase() : '');
      try { id = (await one('SELECT create_org($1,$2,$3) AS id', [p.userId, b.name, slug])).id; }
      catch (e: any) { if (e.code !== '23505') throw e; }
    }
    await withOrg(id!, tx => audit(tx, req, 'org.create', { type: 'org', id: id! }));
    return { id, ...(await me(p.userId)) };
  });

  app.get('/api/orgs/:orgId', async (req) => {
    const o = await requireOrg(req);
    return withOrg(o.id, async tx => {
      const org = (await tx.query('SELECT id, name, slug, plan, subscription_status, seats, region, created_at FROM orgs')).rows[0];
      const members = Number((await tx.query('SELECT count(*) FROM memberships')).rows[0].count);
      const projects = Number((await tx.query('SELECT count(*) FROM projects WHERE archived_at IS NULL')).rows[0].count);
      const runs = await usageThisMonth(tx, 'runs');
      const plan = planOf(org.plan);
      return { org, role: o.role, plan, usage: { members, projects, runs_this_month: runs } };
    });
  });

  app.patch('/api/orgs/:orgId', async (req) => {
    const o = await requireOrg(req, 'admin');
    const b = z.object({ name: z.string().trim().min(2).max(80) }).parse(req.body);
    return withOrg(o.id, async tx => {
      await tx.query('UPDATE orgs SET name = $1', [b.name]);
      await audit(tx, req, 'org.rename', { type: 'org', id: o.id }, { name: b.name });
      return { ok: true };
    });
  });

  // ---- members and invites
  app.get('/api/orgs/:orgId/members', async (req) => {
    const o = await requireOrg(req);
    return withOrg(o.id, async tx => ({
      members: (await tx.query(`SELECT m.user_id, m.role, m.created_at, u.email, u.name FROM memberships m JOIN users u ON u.id = m.user_id ORDER BY m.created_at`)).rows,
      invites: (await tx.query(`SELECT id, email, role, expires_at FROM invites WHERE accepted_at IS NULL AND expires_at > now()`)).rows,
    }));
  });

  app.post('/api/orgs/:orgId/invites', async (req) => {
    const o = await requireOrg(req, 'admin');
    const b = z.object({ email: z.string().trim().toLowerCase().email(), role: RoleZ.default('developer') }).parse(req.body);
    if (b.role === 'owner' && o.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only owners can invite owners');
    const token = newToken();
    await withOrg(o.id, async tx => {
      const org = (await tx.query('SELECT name, plan FROM orgs')).rows[0];
      const max = planOf(org.plan).maxUsers;
      const n = Number((await tx.query(`SELECT (SELECT count(*) FROM memberships) + (SELECT count(*) FROM invites WHERE accepted_at IS NULL AND expires_at > now()) AS n`)).rows[0].n);
      if (max !== null && n >= max) throw new LimitError('seat_limit', `The ${planOf(org.plan).name} plan allows ${max} users. Upgrade to add more.`);
      await tx.query(`INSERT INTO invites (org_id, email, role, token_hash, invited_by, expires_at) VALUES (app_org(), $1, $2, $3, $4, now() + interval '7 days')`,
        [b.email, b.role, hashToken(token), req.principal!.userId]);
      await audit(tx, req, 'member.invite', { type: 'email', id: b.email }, { role: b.role });
      await sendEmail(b.email, `You're invited to ${org.name} on Bunyaad`,
        `${req.principal!.email} invited you to join ${org.name} as ${b.role}.\nAccept: ${config.publicUrl}/?invite=${token}\nThe link expires in 7 days.`);
    });
    return { sent: true };
  });

  app.post('/api/invites/accept', async (req) => {
    const p = await requireUser(req);
    const { token } = z.object({ token: z.string().min(20).max(100) }).parse(req.body);
    const r = await one('SELECT accept_invite($1, $2, $3) AS org_id', [hashToken(token), p.userId, p.email]);
    if (!r?.org_id) throw new HttpError(400, 'bad_invite', 'This invite is expired, used, or for a different email');
    await withOrg(r.org_id, tx => audit(tx, req, 'member.join', { type: 'user', id: p.userId }));
    return { org_id: r.org_id, ...(await me(p.userId)) };
  });

  app.patch('/api/orgs/:orgId/members/:userId', async (req) => {
    const o = await requireOrg(req, 'admin');
    const { userId } = req.params as any;
    const { role } = z.object({ role: RoleZ }).parse(req.body);
    return withOrg(o.id, async tx => {
      const cur = (await tx.query('SELECT role FROM memberships WHERE user_id = $1', [userId])).rows[0];
      if (!cur) throw new HttpError(404, 'not_found', 'Member not found');
      if ((cur.role === 'owner' || role === 'owner') && o.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only owners can change owners');
      if (cur.role === 'owner' && role !== 'owner') await lastOwnerGuard(tx);
      await tx.query('UPDATE memberships SET role = $1 WHERE user_id = $2', [role, userId]);
      await audit(tx, req, 'member.role', { type: 'user', id: userId }, { from: cur.role, to: role });
      return { ok: true };
    });
  });

  app.delete('/api/orgs/:orgId/members/:userId', async (req) => {
    const { userId } = req.params as any;
    const self = (await requireUser(req)).userId === userId;
    const o = await requireOrg(req, self ? 'viewer' : 'admin');
    return withOrg(o.id, async tx => {
      const cur = (await tx.query('SELECT role FROM memberships WHERE user_id = $1', [userId])).rows[0];
      if (!cur) throw new HttpError(404, 'not_found', 'Member not found');
      if (cur.role === 'owner' && !self && o.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only owners can remove owners');
      if (cur.role === 'owner') await lastOwnerGuard(tx);
      await tx.query('DELETE FROM memberships WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM api_tokens WHERE user_id = $1', [userId]);
      await audit(tx, req, 'member.remove', { type: 'user', id: userId });
      return { ok: true };
    });
  });

  // ---- API tokens (for CI and the CLI)
  app.get('/api/orgs/:orgId/tokens', async (req) => {
    const o = await requireOrg(req, 'developer');
    return withOrg(o.id, async tx => ({ tokens: (await tx.query(
      'SELECT id, name, role, project_id, expires_at, last_used_at, created_at FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC', [req.principal!.userId])).rows }));
  });

  app.post('/api/orgs/:orgId/tokens', async (req) => {
    const o = await requireOrg(req, 'developer');
    if (req.principal!.kind !== 'session') throw new HttpError(403, 'forbidden', 'Create tokens from the web app');
    const b = z.object({ name: z.string().trim().min(1).max(80), role: RoleZ.exclude(['owner']).default('developer'),
      project_id: z.string().uuid().optional(), days: z.number().int().min(1).max(365).default(90) }).parse(req.body);
    const roleRank = ['viewer', 'billing', 'developer', 'admin', 'owner'];
    if (roleRank.indexOf(b.role) > roleRank.indexOf(o.role)) throw new HttpError(403, 'forbidden', 'A token cannot have more rights than you');
    const token = newToken('bny_');
    const row = await withOrg(o.id, async tx => {
      const r = (await tx.query(`INSERT INTO api_tokens (org_id, user_id, name, token_hash, project_id, role, expires_at)
        VALUES (app_org(), $1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING id, name, role, expires_at`,
        [req.principal!.userId, b.name, hashToken(token), b.project_id ?? null, b.role, b.days])).rows[0];
      await audit(tx, req, 'token.create', { type: 'token', id: r.id }, { role: b.role });
      return r;
    });
    return { ...row, token }; // shown once
  });

  app.delete('/api/orgs/:orgId/tokens/:id', async (req) => {
    const o = await requireOrg(req, 'developer');
    const { id } = req.params as any;
    return withOrg(o.id, async tx => {
      const r = await tx.query('DELETE FROM api_tokens WHERE id = $1 AND (user_id = $2 OR $3) RETURNING id', [id, req.principal!.userId, o.role === 'owner' || o.role === 'admin']);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Token not found');
      await audit(tx, req, 'token.revoke', { type: 'token', id });
      return { ok: true };
    });
  });

  // ---- audit log
  app.get('/api/orgs/:orgId/audit', async (req, reply) => {
    const o = await requireOrg(req, 'admin');
    const { format, before } = z.object({ format: z.enum(['json', 'csv']).default('json'), before: z.coerce.number().optional() }).parse(req.query);
    return withOrg(o.id, async tx => {
      const plan = (await tx.query('SELECT plan FROM orgs')).rows[0].plan;
      if (format === 'csv' && !has(plan, 'audit_export')) throw new LimitError('feature', 'Audit export needs the Business plan');
      const rows = (await tx.query(`SELECT a.id, a.at, a.action, a.target_type, a.target_id, a.actor_kind, u.email AS actor, a.ip, a.meta
        FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id WHERE ($1::bigint IS NULL OR a.id < $1) ORDER BY a.id DESC LIMIT $2`,
        [before ?? null, format === 'csv' ? 100000 : 100])).rows;
      if (format === 'json') return { events: rows };
      const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      reply.header('content-type', 'text/csv').header('content-disposition', 'attachment; filename="audit.csv"');
      return ['at,actor,action,target_type,target_id,ip,meta', ...rows.map(r => [r.at.toISOString(), r.actor ?? r.actor_kind, r.action, r.target_type, r.target_id, r.ip, JSON.stringify(r.meta)].map(cell).join(','))].join('\n');
    });
  });
}

async function lastOwnerGuard(tx: any) {
  const n = Number((await tx.query(`SELECT count(*) FROM memberships WHERE role = 'owner'`)).rows[0].count);
  if (n <= 1) throw new HttpError(400, 'last_owner', 'An organization needs at least one owner');
}

export type { Role };
