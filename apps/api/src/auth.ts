import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { one, q } from './db.js';
import { hashToken, newToken } from './crypto.js';

export type Role = 'owner' | 'admin' | 'developer' | 'viewer' | 'billing';
const RANK: Record<Role, number> = { viewer: 1, billing: 1, developer: 2, admin: 3, owner: 4 };

export interface Principal {
  userId: string;
  email: string;
  kind: 'session' | 'api_token';
  tokenOrg?: string;        // API tokens are bound to one org
  tokenProject?: string;    // ... and optionally one project
  tokenRole?: Role;
}

declare module 'fastify' {
  interface FastifyRequest { principal?: Principal; org?: { id: string; role: Role } }
}

export const SESSION_COOKIE = 'bny_session';

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export async function createSession(userId: string, req: FastifyRequest, reply: FastifyReply) {
  const token = newToken();
  const expires = new Date(Date.now() + config.sessionDays * 864e5);
  await q('INSERT INTO sessions (user_id, token_hash, expires_at, ip, user_agent) VALUES ($1,$2,$3,$4,$5)',
    [userId, hashToken(token), expires, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)]);
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: config.publicUrl.startsWith('https://'), expires,
  });
}

export async function endSession(req: FastifyRequest, reply: FastifyReply) {
  const t = req.cookies[SESSION_COOKIE];
  if (t) await q('DELETE FROM sessions WHERE token_hash = $1', [hashToken(t)]);
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

/** Who is calling: a browser session cookie, or "Authorization: Bearer bny_..." API token. */
export async function identify(req: FastifyRequest): Promise<Principal | undefined> {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer bny_')) {
    const t = await one('SELECT * FROM resolve_api_token($1)', [hashToken(auth.slice(7))]);
    if (!t) return undefined;
    const u = await one('SELECT email FROM users WHERE id = $1', [t.user_id]);
    return { userId: t.user_id, email: u?.email, kind: 'api_token', tokenOrg: t.org_id, tokenProject: t.project_id ?? undefined, tokenRole: t.role };
  }
  const c = req.cookies[SESSION_COOKIE];
  if (!c) return undefined;
  const s = await one(
    `SELECT s.user_id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [hashToken(c)]);
  return s ? { userId: s.user_id, email: s.email, kind: 'session' } : undefined;
}

export async function requireUser(req: FastifyRequest): Promise<Principal> {
  if (!req.principal) req.principal = await identify(req);
  if (!req.principal) throw new HttpError(401, 'unauthenticated', 'Please sign in');
  // Cookie-based writes must come from our own pages (CSRF defence in addition to SameSite).
  if (req.principal.kind === 'session' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    // Same-origin rule: the page that sends the request must come from this server's own address
    // (whatever IP or domain it is reached on), or from PUBLIC_URL. Other sites cannot forge Origin.
    const origin = req.headers.origin;
    let sameHost = false;
    try { sameHost = !!origin && new URL(origin).host === req.headers.host; } catch { /* bad Origin header */ }
    if (origin && !sameHost && origin !== config.publicUrl && !(!config.isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)))
      throw new HttpError(403, 'bad_origin', 'Request blocked: wrong origin');
  }
  return req.principal;
}

/** Caller must be a member of :orgId with at least `min` role. Sets req.org. */
export async function requireOrg(req: FastifyRequest, min: Role = 'viewer'): Promise<{ id: string; role: Role }> {
  const p = await requireUser(req);
  const orgId = (req.params as any).orgId as string;
  if (!/^[0-9a-f-]{36}$/i.test(orgId ?? '')) throw new HttpError(404, 'not_found', 'Organization not found');
  if (p.kind === 'api_token' && p.tokenOrg !== orgId) throw new HttpError(404, 'not_found', 'Organization not found');
  const row = await one<{ role: Role }>('SELECT member_role($1, $2) AS role', [orgId, p.userId]);
  let role = row?.role;
  if (!role) throw new HttpError(404, 'not_found', 'Organization not found'); // don't reveal it exists
  if (p.kind === 'api_token' && p.tokenRole && RANK[p.tokenRole] < RANK[role]) role = p.tokenRole;
  if (RANK[role] < RANK[min] || (min === 'billing' && !['owner', 'admin', 'billing'].includes(role)))
    throw new HttpError(403, 'forbidden', `This needs the ${min} role or higher`);
  req.org = { id: orgId, role };
  return req.org;
}

export function atLeast(role: Role, min: Role) { return RANK[role] >= RANK[min]; }
