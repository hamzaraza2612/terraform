import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ownerPool } from './db.js';
import { config } from './config.js';

const dir = fileURLToPath(new URL('../migrations/', import.meta.url));

/** Apply new .sql files in order, each in its own transaction. Safe to run on every start. */
export async function migrate(log = console.log) {
  const c = await ownerPool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727001)');  // one migrator at a time
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      const sql = readFileSync(dir + f, 'utf8').replace(/CREATE TABLE schema_migrations[^;]*;/, '');
      await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        await c.query('COMMIT');
        log(`migration applied: ${f}`);
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
    if (config.appDbPassword) {
      // let the app role log in with the configured password
      await c.query(`ALTER ROLE bunyaad_app LOGIN PASSWORD '${config.appDbPassword.replace(/'/g, "''")}'`);
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    c.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrate().then(() => ownerPool.end()).catch(e => { console.error(e); process.exit(1); });
}
