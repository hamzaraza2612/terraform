import type { FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { one, withOrg } from '../db.js';
import { HttpError, requireOrg } from '../auth.js';
import { audit } from '../audit.js';
import { planOf } from '../plans.js';
import { usageThisMonth } from './orgs.js';

// Paddle Billing is the merchant of record: it runs checkout, invoices, tax and retries.
// Bunyaad only listens to its webhooks and keeps the org's plan in step.

/** Verify "Paddle-Signature: ts=...;h1=..." = HMAC-SHA256(secret, `${ts}:${rawBody}`), within 5 minutes. */
export function verifyPaddle(header: string | undefined, raw: string, secret: string, now = Date.now()): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(';').map(kv => kv.split('=') as [string, string]));
  const ts = Number(parts.ts);
  if (!ts || Math.abs(now / 1000 - ts) > 300) return false;
  const want = createHmac('sha256', secret).update(`${ts}:${raw}`).digest('hex');
  const got = String(parts.h1 ?? '');
  return got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

function planForPrice(priceId: string): 'team' | 'business' | null {
  const p = config.paddle.prices;
  if ([p.team_month, p.team_year].includes(priceId)) return 'team';
  if ([p.business_month, p.business_year].includes(priceId)) return 'business';
  return null;
}

export default async function routes(app: FastifyInstance) {
  // What the browser needs to open Paddle checkout (no secrets).
  app.get('/api/billing/config', async () => ({
    enabled: Boolean(config.paddle.clientToken),
    environment: config.paddle.env, client_token: config.paddle.clientToken ?? null,
    prices: config.paddle.prices,
  }));

  app.get('/api/orgs/:orgId/billing', async (req) => {
    const o = await requireOrg(req, 'viewer');
    return withOrg(o.id, async tx => {
      const org = (await tx.query('SELECT plan, subscription_status, seats, billing_customer_id IS NOT NULL AS has_customer FROM orgs')).rows[0];
      const plan = planOf(org.plan);
      const runs = await usageThisMonth(tx, 'runs');
      const over = Math.max(0, runs - plan.runsPerMonth);
      return { ...org, plan, usage: { runs, included: plan.runsPerMonth, overage_runs: over,
        overage_usd: plan.overageUsdPerRun ? +(over * plan.overageUsdPerRun).toFixed(2) : 0 }, can_manage: ['owner', 'admin', 'billing'].includes(o.role) };
    });
  });

  // Paddle customer portal (update card, cancel, invoices). Needs PADDLE_API_KEY.
  app.post('/api/orgs/:orgId/billing/portal', async (req) => {
    const o = await requireOrg(req, 'billing');
    const key = process.env.PADDLE_API_KEY;
    if (!key) throw new HttpError(400, 'not_configured', 'Billing portal is not configured');
    const org = await withOrg(o.id, async tx => (await tx.query('SELECT billing_customer_id, subscription_id FROM orgs')).rows[0]);
    if (!org.billing_customer_id) throw new HttpError(400, 'no_customer', 'This organization has no subscription yet');
    const host = config.paddle.env === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com';
    const r = await fetch(`${host}/customers/${org.billing_customer_id}/portal-sessions`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subscription_ids: org.subscription_id ? [org.subscription_id] : [] }) });
    const j: any = await r.json();
    if (!r.ok) throw new HttpError(502, 'billing_error', j?.error?.detail ?? 'Paddle error');
    return { url: j.data.urls.general.overview };
  });

  app.post('/api/webhooks/paddle', { config: { rateLimit: { max: 300, timeWindow: '1 minute' } } }, async (req, reply) => {
    const secret = config.paddle.webhookSecret;
    const raw = (req as any).rawBody as string;
    if (!secret || !verifyPaddle(req.headers['paddle-signature'] as string, raw, secret)) return reply.status(401).send({ error: 'bad_signature' });
    const ev = req.body as any;
    const evId = String(ev.event_id ?? '');
    if (!evId) return reply.status(400).send({ error: 'no_event_id' });
    const d = ev.data ?? {};
    const orgHint = z.string().uuid().safeParse(d.custom_data?.org_id).success ? d.custom_data.org_id : null;
    const org = await one('SELECT org_by_billing($1, $2, $3) AS id', ['paddle', d.customer_id ?? '', orgHint]);
    if (!org?.id) { req.log.warn({ evId }, 'paddle event for unknown org'); return { ok: true, ignored: true }; }
    await withOrg(org.id, async tx => {
      // idempotency: Paddle retries; a seen event id is a no-op
      const ins = await tx.query(`INSERT INTO billing_events (event_id, provider, org_id, type, payload) VALUES ($1,'paddle',$2,$3,$4) ON CONFLICT DO NOTHING`,
        [evId, org.id, ev.event_type, ev]);
      if (!ins.rowCount) return;
      if (String(ev.event_type).startsWith('subscription.')) {
        const item = (d.items ?? [])[0];
        const plan = item ? planForPrice(item.price?.id) : null;
        const status: string = d.status;
        const active = ['active', 'trialing', 'past_due'].includes(status);
        const newPlan = active && plan ? plan : 'free';
        await tx.query(`UPDATE orgs SET plan = $1, subscription_status = $2, subscription_id = $3, billing_provider = 'paddle',
          billing_customer_id = $4, seats = $5`, [newPlan, status, d.id, d.customer_id, item?.quantity ?? 1]);
        await audit(tx, null, 'billing.subscription', { type: 'org', id: org.id }, { status, plan: newPlan, event: ev.event_type });
      }
    });
    return { ok: true };
  });
}
