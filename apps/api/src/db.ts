import pg from 'pg';
import { readFileSync } from 'node:fs';
import { config } from './config.js';

const ssl = config.dbSslCa ? { ca: readFileSync(config.dbSslCa, 'utf8'), rejectUnauthorized: true } : undefined;
// Owner pool: only for migrations and the SECURITY DEFINER lookups (they enforce their own rules).
export const ownerPool = new pg.Pool({ connectionString: config.databaseUrl, max: 4, ssl });
// App pool: every tenant query. Row-level security applies to this role.
export const appPool = new pg.Pool({ connectionString: config.appDatabaseUrl, max: 20, ssl });

export type Tx = pg.PoolClient;

/** Run fn inside a transaction scoped to one organization. Rows of other orgs are invisible. */
export async function withOrg<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const c = await appPool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Queries on global tables (users, sessions) and SECURITY DEFINER functions. No tenant context. */
export async function q<T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await appPool.query<T>(sql, params);
  return r.rows;
}

export async function one<T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await q<T>(sql, params))[0];
}

export async function closeDb() {
  await Promise.all([ownerPool.end(), appPool.end()]);
}
