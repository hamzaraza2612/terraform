// Go-live check: reads the same environment the server uses and says, in plain words, what is missing.
// Run before launch and after every config change:  npm run preflight   (exit code 1 = not ready)
// The server also runs the setting checks at start in production and logs every FAIL/WARN line.
import pg from 'pg';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type Level = 'PASS' | 'WARN' | 'FAIL';
export interface Finding { level: Level; what: string; fix?: string }

const env = process.env;
const set = (k: string) => typeof env[k] === 'string' && env[k]!.trim() !== '';

/** Checks that need only the environment. Safe to call at server start. */
export function checkSettings(): Finding[] {
  const out: Finding[] = [];
  const add = (ok: boolean, what: string, fix: string, level: Level = 'FAIL') => out.push(ok ? { level: 'PASS', what } : { level, what, fix });
  const prod = env.NODE_ENV === 'production';
  add(prod, 'NODE_ENV is production', 'Set NODE_ENV=production on the live servers', 'WARN');

  const url = env.PUBLIC_URL ?? '';
  add(/^https:\/\/[^/]+/.test(url) && !/localhost|127\.0\.0\.1/.test(url), 'PUBLIC_URL is a public https address', 'Set PUBLIC_URL=https://your-domain (used in emails, OIDC and Paddle links)');

  const mk = Buffer.from(env.MASTER_KEY ?? '', 'base64');
  const devKey = (env.MASTER_KEY ?? '').startsWith('ZGV2LW9ubHkt');
  add(mk.length >= 32 && !devKey, 'MASTER_KEY is 32+ random bytes (not the dev key)', 'Generate with: openssl rand -base64 32. Keep a copy offline: losing it makes stored secrets unreadable');
  add(set('OIDC_PRIVATE_KEY') && /BEGIN (RSA )?PRIVATE KEY/.test((env.OIDC_PRIVATE_KEY ?? '').replace(/\\n/g, '\n')), 'OIDC_PRIVATE_KEY is a PEM private key',
    'Generate with: openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048');
  add(set('DATABASE_URL') || (set('DB_HOST') && set('DB_USER') && set('DB_PASSWORD')), 'Owner database connection is set', 'Set DATABASE_URL, or DB_HOST + DB_USER + DB_PASSWORD');
  add(set('APP_DATABASE_URL') || set('APP_DB_PASSWORD'), 'App database role password is set', 'Set APP_DB_PASSWORD (role bunyaad_app, subject to row-level security)');
  add(set('DB_SSL_CA') ? existsSync(env.DB_SSL_CA!) : false, 'Database TLS CA bundle is set and present', 'Set DB_SSL_CA to the RDS CA bundle path (the image ships /app/rds-ca.pem)', 'WARN');

  const rm = env.RUNNER_MODE ?? 'docker';
  add(rm !== 'local' || !prod, 'Customer code never runs inside the worker (RUNNER_MODE is not local)',
    'Use RUNNER_MODE=pool with the compose "runner" service, or ecs on AWS. local would run customer OpenTofu next to the database password and MASTER_KEY');
  add(env.RUNNER_NETWORK_POLICY !== 'off-unsafe-dev-only', 'Job network policy is enforced (RUNNER_NETWORK_POLICY is not off)',
    'Remove RUNNER_NETWORK_POLICY=off-unsafe-dev-only: it lets customer jobs reach each other, the host and cloud metadata');
  if (rm === 'pool') add((env.RUNNER_POOL_SECRET ?? '').length >= 24, 'RUNNER_POOL_SECRET is set (24+ characters)', 'Run scripts/setup-env.sh again; it adds the secret without touching other settings');

  const ep = env.EMAIL_PROVIDER ?? 'log';
  add(ep === 'resend' && set('RESEND_API_KEY'), 'Email is sent through Resend', ep === 'ses'
    ? 'EMAIL_PROVIDER=ses is not implemented: emails would only be logged. Use resend'
    : 'Set EMAIL_PROVIDER=resend and RESEND_API_KEY. Without it sign-in links and invites never reach users');
  const from = env.EMAIL_FROM ?? '';
  add(!/bunyaad\.dev/.test(from) && /@/.test(from), 'EMAIL_FROM uses your own verified domain', 'Set EMAIL_FROM="Bunyaad <no-reply@your-domain>" and verify the domain in Resend');

  add(env.PADDLE_ENV === 'production', 'Paddle is in production mode', 'PADDLE_ENV is sandbox: test cards only, no real money. Fine for a soft launch', 'WARN');
  for (const k of ['PADDLE_CLIENT_TOKEN', 'PADDLE_WEBHOOK_SECRET', 'PADDLE_PRICE_TEAM_MONTH', 'PADDLE_PRICE_BUSINESS_MONTH'])
    add(set(k), `${k} is set`, `Copy it from the Paddle dashboard; without it paid plans cannot be bought`, 'WARN');

  add(set('GITHUB_CLIENT_ID') && set('GITHUB_CLIENT_SECRET'), 'GitHub sign-in is configured', 'Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, or users can only sign in by email', 'WARN');
  add(set('GITHUB_APP_ID') && set('GITHUB_APP_PRIVATE_KEY') && set('GITHUB_APP_SLUG'), 'GitHub App is configured (pull requests, repo import)',
    'Set GITHUB_APP_ID, GITHUB_APP_SLUG and GITHUB_APP_PRIVATE_KEY. Without it users must paste a personal token', 'WARN');
  const web = env.WEB_DIR ?? fileURLToPath(new URL('../../../', import.meta.url));
  const legal = ['terms', 'privacy', 'refunds'].map(p => `${web}legal/${p}.html`);
  const missingLegal = legal.filter(f => !existsSync(f));
  const placeholders = legal.filter(f => existsSync(f) && /\[(COMPANY|SUPPORT EMAIL|REGISTERED ADDRESS|GOVERNING LAW)|Template prepared for launch/.test(readFileSync(f, 'utf8')));
  add(!missingLegal.length && !placeholders.length, 'Terms, privacy and refund pages are filled in', missingLegal.length
    ? `Missing: ${missingLegal.join(', ')}` : `Replace the [BRACKETED] placeholders and remove the template note in: ${placeholders.map(f => f.split('/').pop()).join(', ')}`);
  return out;
}

/** Checks that talk to the database. */
async function checkDatabase(): Promise<Finding[]> {
  const out: Finding[] = [];
  const url = env.DATABASE_URL ?? (env.DB_HOST ? `postgres://${encodeURIComponent(env.DB_USER ?? '')}:${encodeURIComponent(env.DB_PASSWORD ?? '')}@${env.DB_HOST}:${env.DB_PORT ?? 5432}/${env.DB_NAME ?? 'bunyaad'}` : undefined);
  if (!url) return [{ level: 'FAIL', what: 'Database reachable', fix: 'No database settings' }];
  const ssl = env.DB_SSL_CA && existsSync(env.DB_SSL_CA) ? { ca: readFileSync(env.DB_SSL_CA, 'utf8'), rejectUnauthorized: true } : undefined;
  const c = new pg.Client({ connectionString: url, ssl, connectionTimeoutMillis: 5000 });
  try {
    await c.connect();
    out.push({ level: 'PASS', what: 'Database reachable' });
    const dir = fileURLToPath(new URL('../migrations/', import.meta.url));
    const want = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.sql')) : [];
    const have = new Set((await c.query('SELECT name FROM schema_migrations').catch(() => ({ rows: [] as any[] }))).rows.map(r => r.name));
    const missing = want.filter(f => !have.has(f));
    out.push(missing.length ? { level: 'WARN', what: 'Database migrations', fix: `Not applied yet: ${missing.join(', ')} (the server applies them at start)` } : { level: 'PASS', what: 'All database migrations applied' });
    const r = await c.query(`SELECT count(*)::int AS n FROM pg_tables t JOIN pg_class k ON k.relname = t.tablename
      WHERE t.schemaname = 'public' AND t.tablename <> 'schema_migrations' AND NOT k.relrowsecurity
      AND EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_name = t.tablename AND c.column_name = 'org_id')`).catch(() => null);
    if (r) out.push(r.rows[0].n ? { level: 'FAIL', what: 'Row-level security on every tenant table', fix: `${r.rows[0].n} table(s) with org_id have RLS off` } : { level: 'PASS', what: 'Row-level security on every tenant table' });
  } catch (e) {
    out.push({ level: 'FAIL', what: 'Database reachable', fix: (e as Error).message });
  } finally { await c.end().catch(() => {}); }
  return out;
}

export function report(findings: Finding[], log: (s: string) => void = console.log) {
  for (const f of findings) log(`${f.level.padEnd(4)}  ${f.what}${f.fix ? `\n      → ${f.fix}` : ''}`);
  const fails = findings.filter(f => f.level === 'FAIL').length, warns = findings.filter(f => f.level === 'WARN').length;
  log(`\n${fails ? `NOT READY: ${fails} must be fixed` : 'READY'}${warns ? `, ${warns} warning${warns > 1 ? 's' : ''}` : ''}`);
  return fails;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const skipDb = process.argv.includes('--no-db');
  const all = [...checkSettings(), ...(skipDb ? [] : await checkDatabase())];
  process.exit(report(all) ? 1 : 0);
}
