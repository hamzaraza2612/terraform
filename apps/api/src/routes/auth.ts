import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { one, q } from '../db.js';
import { hashPassword, hashToken, newToken, verifyPassword } from '../crypto.js';
import { createSession, endSession, HttpError, requireUser } from '../auth.js';
import { sendEmail } from '../email.js';

const Email = z.string().trim().toLowerCase().email().max(254);
const Password = z.string().min(10, 'Use at least 10 characters').max(200);

export function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'org';
}

/** First login creates a personal organization so the user can start immediately. */
async function ensureFirstOrg(userId: string, name: string) {
  const has = await one('SELECT 1 FROM user_orgs($1) LIMIT 1', [userId]);
  if (has) return;
  const base = slugify(name || 'my-org');
  for (let i = 0; i < 5; i++) {
    const slug = i ? `${base}-${newToken().slice(0, 5).toLowerCase()}` : base;
    try { await q('SELECT create_org($1, $2, $3)', [userId, `${name || 'My'} workspace`.trim(), slug]); return; }
    catch (e: any) { if (e.code !== '23505') throw e; }
  }
}

export async function me(userId: string) {
  const u = await one('SELECT id, email, name, email_verified, github_id IS NOT NULL AS github FROM users WHERE id = $1', [userId]);
  const orgs = await q('SELECT org_id AS id, name, slug, plan, role FROM user_orgs($1)', [userId]);
  return { user: u, orgs };
}

export default async function routes(app: FastifyInstance) {
  const strict = { config: { rateLimit: { max: Number(process.env.AUTH_RATE_LIMIT ?? 10), timeWindow: '1 minute' } } };

  app.post('/api/auth/signup', strict, async (req, reply) => {
    const b = z.object({ email: Email, password: Password, name: z.string().trim().max(100).default('') }).parse(req.body);
    const exists = await one('SELECT 1 FROM users WHERE email = $1', [b.email]);
    if (exists) throw new HttpError(409, 'email_taken', 'An account with this email already exists. Sign in instead.');
    const u = await one('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id',
      [b.email, b.name, await hashPassword(b.password)]);
    await ensureFirstOrg(u.id, b.name || b.email.split('@')[0]);
    await sendVerify(b.email);
    await createSession(u.id, req, reply);
    return me(u.id);
  });

  app.post('/api/auth/login', strict, async (req, reply) => {
    const b = z.object({ email: Email, password: z.string().max(200) }).parse(req.body);
    const u = await one('SELECT id, password_hash FROM users WHERE email = $1', [b.email]);
    const ok = await verifyPassword(b.password, u?.password_hash ?? 'scrypt$AAAA$AAAA'); // same work either way
    if (!u || !ok) throw new HttpError(401, 'bad_login', 'Wrong email or password');
    await createSession(u.id, req, reply);
    return me(u.id);
  });

  // Passwordless: email a one-time link that signs in (and creates the account if new).
  app.post('/api/auth/magic', strict, async (req) => {
    const { email } = z.object({ email: Email }).parse(req.body);
    const token = newToken();
    await q(`INSERT INTO email_tokens (token_hash, email, purpose, expires_at) VALUES ($1,$2,'login', now() + interval '15 minutes')`,
      [hashToken(token), email]);
    await sendEmail(email, 'Your Bunyaad sign-in link',
      `Sign in to Bunyaad:\n${config.publicUrl}/api/auth/magic/verify?token=${token}\n\nThe link works once and expires in 15 minutes.`);
    return { sent: true };
  });

  app.get('/api/auth/magic/verify', async (req, reply) => {
    const { token } = z.object({ token: z.string().min(20).max(100) }).parse(req.query);
    const t = await one(`UPDATE email_tokens SET used_at = now()
      WHERE token_hash = $1 AND purpose IN ('login','verify') AND used_at IS NULL AND expires_at > now() RETURNING email, purpose`, [hashToken(token)]);
    if (!t) return reply.redirect('/?auth=expired');
    let u = await one('SELECT id FROM users WHERE email = $1', [t.email]);
    if (!u) u = await one('INSERT INTO users (email, email_verified) VALUES ($1, true) RETURNING id', [t.email]);
    else await q('UPDATE users SET email_verified = true WHERE id = $1', [u.id]);
    await ensureFirstOrg(u.id, String(t.email).split('@')[0]);
    await createSession(u.id, req, reply);
    return reply.redirect('/?auth=ok');
  });

  app.get('/api/auth/providers', async () => ({ password: true, magic_link: true, github: Boolean(config.github.clientId) }));

  app.post('/api/auth/logout', async (req, reply) => { await endSession(req, reply); return { ok: true }; });

  app.get('/api/me', async (req) => me((await requireUser(req)).userId));

  app.patch('/api/me', async (req) => {
    const p = await requireUser(req);
    const b = z.object({ name: z.string().trim().max(100).optional(), password: Password.optional(), current_password: z.string().optional() }).parse(req.body);
    if (b.name !== undefined) await q('UPDATE users SET name = $1 WHERE id = $2', [b.name, p.userId]);
    if (b.password) {
      const u = await one('SELECT password_hash FROM users WHERE id = $1', [p.userId]);
      if (u.password_hash && !(await verifyPassword(b.current_password ?? '', u.password_hash)))
        throw new HttpError(403, 'bad_password', 'Current password is wrong');
      await q('UPDATE users SET password_hash = $1 WHERE id = $2', [await hashPassword(b.password), p.userId]);
      await q('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [p.userId, hashToken(req.cookies.bny_session ?? '')]);
    }
    return me(p.userId);
  });

  // ---- GitHub sign-in (OAuth). Enabled when GITHUB_CLIENT_ID/SECRET are set.
  app.get('/api/auth/github', async (req, reply) => {
    if (!config.github.clientId) throw new HttpError(404, 'disabled', 'GitHub sign-in is not configured');
    const state = newToken();
    reply.setCookie('bny_oauth', state, { path: '/api/auth/github', httpOnly: true, sameSite: 'lax', secure: config.publicUrl.startsWith('https://'), maxAge: 600 });
    const u = new URL('https://github.com/login/oauth/authorize');
    u.searchParams.set('client_id', config.github.clientId);
    u.searchParams.set('redirect_uri', `${config.publicUrl}/api/auth/github/callback`);
    u.searchParams.set('scope', 'read:user user:email');
    u.searchParams.set('state', state);
    return reply.redirect(u.toString());
  });

  app.get('/api/auth/github/callback', async (req, reply) => {
    const { code, state } = z.object({ code: z.string(), state: z.string() }).parse(req.query);
    if (!state || state !== req.cookies.bny_oauth) return reply.redirect('/?auth=failed');
    const tok = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: config.github.clientId, client_secret: config.github.clientSecret, code }),
    }).then(r => r.json()) as any;
    if (!tok.access_token) return reply.redirect('/?auth=failed');
    const gh = (path: string) => fetch(`${config.github.apiUrl}${path}`, { headers: { authorization: `Bearer ${tok.access_token}`, accept: 'application/vnd.github+json' } }).then(r => r.json()) as any;
    const [ghUser, emails] = await Promise.all([gh('/user'), gh('/user/emails')]);
    const primary = (emails as any[]).find(e => e.primary && e.verified)?.email;
    if (!primary) return reply.redirect('/?auth=no_verified_email');
    let u = await one('SELECT id FROM users WHERE github_id = $1 OR email = $2 ORDER BY github_id NULLS LAST LIMIT 1', [ghUser.id, primary]);
    if (!u) u = await one('INSERT INTO users (email, name, github_id, email_verified) VALUES ($1,$2,$3,true) RETURNING id', [primary, ghUser.name ?? ghUser.login, ghUser.id]);
    else await q('UPDATE users SET github_id = $1, email_verified = true WHERE id = $2', [ghUser.id, u.id]);
    await ensureFirstOrg(u.id, ghUser.login);
    await createSession(u.id, req, reply);
    return reply.redirect('/?auth=ok');
  });
}

async function sendVerify(email: string) {
  const token = newToken();
  await q(`INSERT INTO email_tokens (token_hash, email, purpose, expires_at) VALUES ($1,$2,'verify', now() + interval '3 days')`, [hashToken(token), email]);
  await sendEmail(email, 'Confirm your Bunyaad email', `Confirm your email:\n${config.publicUrl}/api/auth/magic/verify?token=${token}`);
}
