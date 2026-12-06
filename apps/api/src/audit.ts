import type { FastifyRequest } from 'fastify';
import type { Tx } from './db.js';

/** Append one line to the org's audit log (inside the caller's tenant transaction). */
export async function audit(tx: Tx, req: FastifyRequest | null, action: string, target?: { type: string; id: string }, meta: object = {}) {
  await tx.query(
    `INSERT INTO audit_log (org_id, actor_id, actor_kind, action, target_type, target_id, ip, meta)
     VALUES (app_org(), $1, $2, $3, $4, $5, $6, $7)`,
    [req?.principal?.userId ?? null, req?.principal?.kind ?? 'system', action, target?.type ?? null, target?.id ?? null, req?.ip ?? null, meta]);
}

/** Count usage per org per day (runs, AI requests, ...). */
export async function count(tx: Tx, metric: string, n = 1) {
  await tx.query(
    `INSERT INTO usage_daily (org_id, metric, value) VALUES (app_org(), $1, $2)
     ON CONFLICT (org_id, day, metric) DO UPDATE SET value = usage_daily.value + EXCLUDED.value`, [metric, n]);
}
