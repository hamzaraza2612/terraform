// Integration tests against a real Postgres and real OpenTofu.
// Needs: TEST_DATABASE_URL (owner) pointing at an empty database, and `tofu` on PATH for run tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { execSync } from 'node:child_process';

const PORT = 18080;
const DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost/bunyaad_test?host=/tmp/pg&port=5433';
process.env.DATABASE_URL = DB;
{ const u = new URL(DB); u.username = 'bunyaad_app'; u.password = 'bunyaad_app'; process.env.APP_DATABASE_URL = u.toString(); }
process.env.PUBLIC_URL = `http://127.0.0.1:${PORT}`;
process.env.PADDLE_WEBHOOK_SECRET = 'whsec_test';
process.env.PADDLE_PRICE_TEAM_MONTH = 'pri_team_m';
process.env.PADDLE_PRICE_BUSINESS_MONTH = 'pri_biz_m';
process.env.RUNNER_MODE = 'local';
process.env.AUTH_RATE_LIMIT = '1000';
process.env.RUNNER_WORKDIR = '/tmp/bunyaad-test-runs';
process.env.RUNNER_POOL_SECRET = 'test-pool-secret-with-enough-length';

const { build } = await import('../src/server.js');
const { migrate } = await import('../src/migrate.js');
const { closeDb, ownerPool, appPool } = await import('../src/db.js');
const { outbox } = await import('../src/email.js');
const { runOnce } = await import('../src/worker.js');
const { setFetch } = await import('../src/git.js');

let app: any;

// ---- tiny client that keeps a cookie jar per user
class Client {
  cookie = '';
  constructor(public bearer?: string) {}
  async req(method: string, url: string, body?: any, headers: Record<string, string> = {}) {
    const r = await app.inject({ method, url, payload: body, headers: {
      ...(this.cookie ? { cookie: this.cookie } : {}), ...(this.bearer ? { authorization: `Bearer ${this.bearer}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}), origin: process.env.PUBLIC_URL!, ...headers } });
    const sc = r.headers['set-cookie'];
    if (sc) { const v = (Array.isArray(sc) ? sc : [sc]).find((c: string) => c.startsWith('bny_session=')); if (v) this.cookie = v.split(';')[0]; }
    let json: any; try { json = r.json(); } catch { json = r.body; }
    return { status: r.statusCode, body: json, headers: r.headers };
  }
  get = (u: string) => this.req('GET', u);
  post = (u: string, b: any = {}) => this.req('POST', u, b);
  patch = (u: string, b: any) => this.req('PATCH', u, b);
  put = (u: string, b: any) => this.req('PUT', u, b);
  del = (u: string) => this.req('DELETE', u);
}

async function signup(email: string) {
  const c = new Client();
  const r = await c.post('/api/auth/signup', { email, password: 'correct horse battery', name: email.split('@')[0] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { c, org: r.body.orgs[0].id as string, user: r.body.user.id as string };
}

function paddleEvent(orgId: string, status: string, price: string, id = 'evt_' + Math.random().toString(36).slice(2)) {
  const body = JSON.stringify({ event_id: id, event_type: 'subscription.updated', data: { id: 'sub_1', customer_id: 'ctm_1', status,
    custom_data: { org_id: orgId }, items: [{ price: { id: price }, quantity: 3 }] } });
  const ts = Math.floor(Date.now() / 1000);
  const h1 = createHmac('sha256', 'whsec_test').update(`${ts}:${body}`).digest('hex');
  return app.inject({ method: 'POST', url: '/api/webhooks/paddle', payload: body, headers: { 'content-type': 'application/json', 'paddle-signature': `ts=${ts};h1=${h1}` } });
}

const FILES = {
  'main.tf': 'resource "terraform_data" "web" {\n  input = "hello"\n}\noutput "web" { value = terraform_data.web.output }\n',
  'providers.tf': 'terraform {\n  backend "s3" {}\n}\n',   // must be overridden by Bunyaad's state backend
};

before(async () => {
  const admin = DB.replace('/bunyaad_test', '/postgres');
  execSync(`psql "${admin}" -qc "DROP DATABASE IF EXISTS bunyaad_test" -c "CREATE DATABASE bunyaad_test"`);
  await migrate(() => {});
  app = await build({ logger: false });
  await app.listen({ port: PORT, host: '127.0.0.1' });
});
after(async () => { await app.close(); await closeDb(); });

test('sign up creates a workspace; login and logout work', async () => {
  const { c } = await signup('ali@example.com');
  const me = await c.get('/api/me');
  assert.equal(me.body.user.email, 'ali@example.com');
  assert.equal(me.body.orgs.length, 1);
  assert.equal(me.body.orgs[0].role, 'owner');
  assert.equal((await new Client().post('/api/auth/login', { email: 'ali@example.com', password: 'wrong password!' })).status, 401);
  const c2 = new Client();
  assert.equal((await c2.post('/api/auth/login', { email: 'ALI@example.com', password: 'correct horse battery' })).status, 200);
  await c2.post('/api/auth/logout');
  assert.equal((await c2.get('/api/me')).status, 401);
  assert.equal((await new Client().post('/api/auth/signup', { email: 'ali@example.com', password: 'another long pw' })).status, 409);
  assert.equal((await new Client().post('/api/auth/signup', { email: 'x@example.com', password: 'short' })).status, 400);
});

test('magic link signs in once', async () => {
  const c = new Client();
  await c.post('/api/auth/magic', { email: 'sara@example.com' });
  const link = outbox.at(-1)!.text.match(/token=([\w-]+)/)![1];
  const r = await c.get(`/api/auth/magic/verify?token=${link}`);
  assert.equal(r.status, 302);
  assert.equal((await c.get('/api/me')).body.user.email, 'sara@example.com');
  const again = await new Client().get(`/api/auth/magic/verify?token=${link}`);
  assert.match(String(again.headers.location), /expired/);
});

test('tenants cannot see each other, at the API and in the database', async () => {
  const a = await signup('a@acme.com'), b = await signup('b@globex.com');
  const p = await a.c.post(`/api/orgs/${a.org}/projects`, { name: 'shop', cloud: 'aws' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const pid = p.body.project.id;
  assert.equal((await b.c.get(`/api/orgs/${a.org}/projects/${pid}`)).status, 404);
  assert.equal((await b.c.get(`/api/orgs/${a.org}/projects`)).status, 404);
  assert.equal((await b.c.get(`/api/orgs/${b.org}/projects/${pid}`)).status, 404);
  // database level: the app role sees nothing without a tenant, and only its tenant with one
  const c = await appPool.connect();
  try {
    assert.equal((await c.query('SELECT count(*) FROM projects')).rows[0].count, '0');
    await c.query('BEGIN'); await c.query(`SELECT set_config('app.org_id', $1, true)`, [b.org]);
    assert.equal((await c.query('SELECT count(*) FROM projects')).rows[0].count, '0');
    await assert.rejects(c.query(`INSERT INTO projects (org_id, name, cloud, region) VALUES ($1, 'evil', 'aws', 'x')`, [a.org]), /row-level security/);
    await c.query('ROLLBACK');
  } finally { c.release(); }
});

test('roles, invites, seat limits and API tokens', async () => {
  const o = await signup('owner@team.com');
  await o.c.post(`/api/orgs/${o.org}/invites`, { email: 'viewer@team.com', role: 'viewer' });
  const token = outbox.at(-1)!.text.match(/invite=([\w-]+)/)![1];
  const v = new Client();
  await v.post('/api/auth/signup', { email: 'viewer@team.com', password: 'viewer password 1' });
  const acc = await v.post('/api/invites/accept', { token });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  assert.equal((await v.post(`/api/orgs/${o.org}/projects`, { name: 'x', cloud: 'gcp' })).status, 403);
  assert.equal((await v.get(`/api/orgs/${o.org}/projects`)).status, 200);
  // free plan: 2 users max
  const third = await o.c.post(`/api/orgs/${o.org}/invites`, { email: 'third@team.com' });
  assert.equal(third.status, 402);
  // last owner cannot leave
  assert.equal((await o.c.del(`/api/orgs/${o.org}/members/${o.user}`)).status, 400);
  // API token cannot exceed its creator's rights and is bound to the org
  const t = await o.c.post(`/api/orgs/${o.org}/tokens`, { name: 'ci', role: 'developer' });
  assert.match(t.body.token, /^bny_/);
  const api = new Client(t.body.token);
  assert.equal((await api.get(`/api/orgs/${o.org}/projects`)).status, 200);
  assert.equal((await api.post(`/api/orgs/${o.org}/invites`, { email: 'z@z.com' })).status, 403);
  const other = await signup('other@else.com');
  assert.equal((await api.get(`/api/orgs/${other.org}/projects`)).status, 404);
  // cookie writes from a foreign site are refused
  assert.equal((await o.c.req('POST', `/api/orgs/${o.org}/projects`, { name: 'csrf', cloud: 'aws' }, { origin: 'https://evil.example' })).status, 403);
  // reached on another address (server IP): a page from that same address may write
  assert.equal((await o.c.req('POST', `/api/orgs/${o.org}/projects`, { name: 'by-ip', cloud: 'aws' }, { origin: 'http://203.0.113.7:9090', host: '203.0.113.7:9090' })).status, 200);
  assert.equal((await o.c.req('POST', `/api/orgs/${o.org}/projects`, { name: 'by-ip2', cloud: 'aws' }, { origin: 'http://203.0.113.8:9090', host: '203.0.113.7:9090' })).status, 403);
});

test('design versions are append-only and conflicts are caught', async () => {
  const u = await signup('ver@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'p1', cloud: 'azure' })).body.project.id;
  const base = `/api/orgs/${u.org}/projects/${pid}`;
  const s1 = await u.c.post(`${base}/versions`, { graph: { nodes: [{ id: 1 }] }, files: FILES, base_version: 0, cost_month: 10 });
  assert.equal(s1.body.version.version, 1);
  const s2 = await u.c.post(`${base}/versions`, { graph: { nodes: [] }, base_version: 0 });
  assert.equal(s2.status, 409);
  assert.equal((await u.c.post(`${base}/versions`, { graph: { nodes: [] }, files: { '../etc/passwd.tf': 'x' }, base_version: 1 })).status, 400);
  const list = await u.c.get(`${base}/versions`);
  assert.equal(list.body.versions.length, 1);
  const proj = await u.c.get(base);
  assert.equal(proj.body.environments.map((e: any) => e.name).join(','), 'dev,staging,prod');
  // free plan: 3 projects
  await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'p2', cloud: 'aws' });
  await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'p3', cloud: 'aws' });
  assert.equal((await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'p4', cloud: 'aws' })).status, 402);
});

test('audit log records actions and cannot be changed', async () => {
  const u = await signup('audit@example.com');
  await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'aud', cloud: 'do' });
  const log = await u.c.get(`/api/orgs/${u.org}/audit`);
  assert.ok(log.body.events.some((e: any) => e.action === 'project.create'));
  assert.equal((await u.c.get(`/api/orgs/${u.org}/audit?format=csv`)).status, 402); // Business feature
  await assert.rejects(ownerPool.query('UPDATE audit_log SET action = $1', ['x']), /append-only/);
});

test('Paddle webhook: signed events change the plan, bad signatures and replays do nothing', async () => {
  const u = await signup('pay@example.com');
  const bad = await app.inject({ method: 'POST', url: '/api/webhooks/paddle', payload: '{"event_id":"x"}', headers: { 'content-type': 'application/json', 'paddle-signature': 'ts=1;h1=00' } });
  assert.equal(bad.statusCode, 401);
  assert.equal((await paddleEvent(u.org, 'active', 'pri_team_m', 'evt_same')).statusCode, 200);
  let org = await u.c.get(`/api/orgs/${u.org}`);
  assert.equal(org.body.org.plan, 'team');
  assert.equal(org.body.org.seats, 3);
  await paddleEvent(u.org, 'canceled', 'pri_team_m');
  assert.equal((await u.c.get(`/api/orgs/${u.org}`)).body.org.plan, 'free');
  await paddleEvent(u.org, 'active', 'pri_team_m', 'evt_same');            // replay: ignored
  assert.equal((await u.c.get(`/api/orgs/${u.org}`)).body.org.plan, 'free');
});

test('runs: plan limits, approvals, real OpenTofu apply with encrypted state', async () => {
  const u = await signup('run@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'infra', cloud: 'aws' })).body.project.id;
  const base = `/api/orgs/${u.org}/projects/${pid}`;
  await u.c.post(`${base}/versions`, { graph: { nodes: [{}] }, files: FILES, base_version: 0 });
  assert.equal((await u.c.post(`${base}/runs`, { environment: 'dev', kind: 'apply' })).status, 402);   // free: plan only

  // plan on free works, with real tofu
  const plan = await u.c.post(`${base}/runs`, { environment: 'dev', kind: 'plan' });
  assert.equal(plan.body.run.status, 'queued');
  assert.equal(await runOnce(), true);
  let r = await u.c.get(`/api/orgs/${u.org}/runs/${plan.body.run.id}`);
  assert.equal(r.body.run.status, 'succeeded', r.body.logs.map((l: any) => l.line).join('\n'));
  assert.deepEqual(r.body.run.summary, { add: 1, change: 0, destroy: 0 });

  await paddleEvent(u.org, 'active', 'pri_team_m');
  // dev apply: plan first, auto-approved (dev needs no approval), then that exact plan is applied
  const ap = await u.c.post(`${base}/runs`, { environment: 'dev', kind: 'apply' });
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  await runOnce();
  r = await u.c.get(`/api/orgs/${u.org}/runs/${ap.body.run.id}`);
  assert.equal(r.body.run.status, 'queued', r.body.logs.map((l: any) => l.line).join('\n'));
  assert.equal(r.body.run.phase, 'apply');
  assert.equal(r.body.run.approval, 'auto');
  await runOnce();
  r = await u.c.get(`/api/orgs/${u.org}/runs/${ap.body.run.id}`);
  assert.equal(r.body.run.status, 'succeeded', r.body.logs.map((l: any) => l.line).join('\n'));
  assert.ok(r.body.logs.some((l: any) => /Apply complete/.test(l.line)));
  // state is stored encrypted: no plaintext resource names in the database
  const st = (await ownerPool.query(`SELECT sealed FROM state_versions sv JOIN environments e ON e.id = sv.environment_id WHERE e.project_id = $1`, [pid])).rows;
  assert.ok(st.length >= 1);
  assert.ok(!st[0].sealed.toString().includes('terraform_data'));
  // second plan sees no changes (state round-trip works)
  const p2 = await u.c.post(`${base}/runs`, { environment: 'dev', kind: 'plan' });
  await runOnce();
  r = await u.c.get(`/api/orgs/${u.org}/runs/${p2.body.run.id}`);
  assert.deepEqual(r.body.run.summary, { add: 0, change: 0, destroy: 0 });

  // prod apply: a plan is made, then it waits for approval of that plan; sole admin may approve
  const prod = await u.c.post(`${base}/runs`, { environment: 'prod', kind: 'apply' });
  assert.equal(prod.body.run.status, 'queued');
  await runOnce();
  r = await u.c.get(`/api/orgs/${u.org}/runs/${prod.body.run.id}`);
  assert.equal(r.body.run.status, 'needs_approval');
  assert.deepEqual(r.body.run.plan_summary.counts, { create: 1, update: 0, replace: 0, delete: 0, forget: 0 });
  assert.equal(await runOnce(), false);
  assert.equal((await u.c.post(`/api/orgs/${u.org}/runs/${prod.body.run.id}/approve`, { plan_sha256: r.body.run.plan_sha256 })).status, 200);
  await runOnce();
  r = await u.c.get(`/api/orgs/${u.org}/runs/${prod.body.run.id}`);
  assert.equal(r.body.run.status, 'succeeded');
  assert.equal((await u.c.get(`${base}/runs`)).body.runs.length, 4);
});

test('state backend: tokens are scoped and locks are enforced', async () => {
  const u = await signup('state@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 's', cloud: 'gcp' })).body.project.id;
  const env = (await u.c.get(`/api/orgs/${u.org}/projects/${pid}`)).body.environments[0].id;
  const t = (await u.c.post(`/api/orgs/${u.org}/tokens`, { name: 'tf', role: 'developer' })).body.token;
  const basic = (p: string) => ({ authorization: 'Basic ' + Buffer.from('x:' + p).toString('base64') });
  const inj = (method: string, url: string, p: string, payload?: any) => app.inject({ method, url, payload: payload === undefined ? undefined : JSON.stringify(payload), headers: { ...basic(p), 'content-type': 'application/json' } });
  assert.equal((await inj('GET', `/api/state/${env}`, t)).statusCode, 404);
  assert.equal((await inj('POST', `/api/state/${env}/lock`, t, { ID: 'L1', Who: 'me' })).statusCode, 200);
  assert.equal((await inj('POST', `/api/state/${env}/lock`, t, { ID: 'L2' })).statusCode, 423);
  assert.equal((await inj('POST', `/api/state/${env}?ID=L2`, t, { serial: 1 })).statusCode, 409);
  assert.equal((await inj('POST', `/api/state/${env}?ID=L1`, t, { version: 4, serial: 1, resources: [] })).statusCode, 200);
  assert.equal((await inj('DELETE', `/api/state/${env}/lock`, t, { ID: 'L1' })).statusCode, 200);
  assert.equal(JSON.parse((await inj('GET', `/api/state/${env}`, t)).body).serial, 1);
  assert.equal((await inj('GET', `/api/state/${env}`, 'not-a-token')).statusCode, 403);
  const other = await signup('state2@example.com');
  const t2 = (await other.c.post(`/api/orgs/${other.org}/tokens`, { name: 'tf', role: 'developer' })).body.token;
  assert.equal((await inj('GET', `/api/state/${env}`, t2)).statusCode, 404);
});

test('OIDC discovery publishes the signing key', async () => {
  const d = await new Client().get('/.well-known/openid-configuration');
  assert.equal(d.body.issuer, process.env.PUBLIC_URL);
  const j = await new Client().get('/.well-known/jwks.json');
  assert.equal(j.body.keys[0].kty, 'RSA');
});

test('pull request: commits generated files to a branch and opens a PR', async () => {
  const u = await signup('git@example.com');
  const calls: { url: string; body: any }[] = [];
  setFetch((async (url: any, init: any = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), body });
    const ok = (j: any, s = 200) => new Response(JSON.stringify(j), { status: s });
    const u2 = String(url);
    if (u2.endsWith('/user')) return ok({ login: 'acme-bot' });
    if (u2.includes('/git/ref/heads/main')) return ok({ object: { sha: 'base123' } });
    if (u2.includes('/git/commits/base123')) return ok({ tree: { sha: 'tree0' } });
    if (u2.endsWith('/git/trees')) return ok({ sha: 'tree1' });
    if (u2.endsWith('/git/commits')) return ok({ sha: 'c1' });
    if (u2.endsWith('/git/refs')) return calls.filter(c => c.url.endsWith('/git/refs')).length === 1 ? ok({ message: 'Reference already exists' }, 422) : ok({});
    if (u2.endsWith('/pulls')) return ok({ html_url: 'https://github.com/acme/infra/pull/7', number: 7 });
    return ok({ message: 'unexpected ' + u2 }, 500);
  }) as any);
  assert.equal((await u.c.post(`/api/orgs/${u.org}/git/token`, { provider: 'github', token: 'ghp_1234567890abcdef' })).body.account, 'acme-bot');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'Web Shop', cloud: 'aws' })).body.project.id;
  const base = `/api/orgs/${u.org}/projects/${pid}`;
  assert.equal((await u.c.post(`${base}/pull-requests`, {})).status, 400);  // no repo yet
  await u.c.patch(base, { git_repo: 'acme/infra' });
  await u.c.post(`${base}/versions`, { graph: { nodes: [{}, {}] }, files: FILES, base_version: 0, cost_month: 120 });
  const pr = await u.c.post(`${base}/pull-requests`, { checks: { high: 1, medium: 0, low: 2 } });
  assert.equal(pr.status, 200, JSON.stringify(pr.body));
  assert.equal(pr.body.url, 'https://github.com/acme/infra/pull/7');
  assert.equal(pr.body.branch, 'bunyaad/web-shop-v1-2');
  const tree = calls.find(c => c.url.endsWith('/git/trees'))!.body;
  assert.deepEqual(tree.tree.map((t: any) => t.path).sort(), ['infra/main.tf', 'infra/providers.tf']);
  const prCall = calls.find(c => c.url.endsWith('/pulls'))!.body;
  assert.match(prCall.body, /\$120\.00 \/ month/);
  assert.match(prCall.body, /1 high/);
  // the stored token is encrypted
  const row = (await ownerPool.query(`SELECT token_sealed FROM git_connections`)).rows[0];
  assert.ok(!row.token_sealed.toString().includes('ghp_'));
});

test('import: reads *.tf files of one folder from GitHub, read-only, with limits', async () => {
  const u = await signup('import@example.com');
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const BLOBS: Record<string, string> = {
    s1: 'resource "aws_vpc" "main" {\n  cidr_block = "10.0.0.0/16"\n}\n',
    s2: 'resource "aws_s3_bucket" "logs" {\n  bucket = "acme-logs"\n}\n',
  };
  const calls: { url: string; method: string }[] = [];
  setFetch((async (url: any, init: any = {}) => {
    const u2 = String(url); calls.push({ url: u2, method: init.method ?? 'GET' });
    const ok = (j: any, s = 200) => new Response(JSON.stringify(j), { status: s });
    if (u2.endsWith('/user')) return ok({ login: 'acme-bot' });
    if (u2.endsWith('/repos/acme/infra')) return ok({ default_branch: 'trunk' });
    if (u2.includes('/repos/acme/infra/git/trees/trunk?recursive=1')) return ok({ truncated: false, tree: [
      { type: 'blob', path: 'envs/prod/main.tf', sha: 's1', size: 50 },
      { type: 'blob', path: 'envs/prod/storage.tf', sha: 's2', size: 50 },
      { type: 'blob', path: 'envs/prod/huge.tf', sha: 's3', size: 10 * 1024 * 1024 },
      { type: 'blob', path: 'envs/prod/.terraform/modules/x/main.tf', sha: 's4', size: 50 },
      { type: 'blob', path: 'envs/prod/README.md', sha: 's5', size: 50 },
      { type: 'blob', path: 'envs/dev/main.tf', sha: 's6', size: 50 },
      { type: 'tree', path: 'envs/prod', sha: 't1' },
    ] });
    const m = u2.match(/\/git\/blobs\/(\w+)$/);
    if (m && BLOBS[m[1]]) return ok({ encoding: 'base64', content: b64(BLOBS[m[1]]) });
    return ok({ message: 'unexpected ' + u2 }, 500);
  }) as any);
  const imp = (body: any) => u.c.post(`/api/orgs/${u.org}/git/github/import`, body);
  assert.equal((await imp({ repo: 'acme/infra' })).status, 400);                       // not connected yet
  await u.c.post(`/api/orgs/${u.org}/git/token`, { provider: 'github', token: 'ghp_1234567890abcdef' });
  assert.equal((await imp({ repo: '../../etc' })).status, 400);                         // repo name is validated
  const r = await imp({ repo: 'acme/infra', path: '/envs/prod/' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ref, 'trunk');                                                     // default branch looked up
  assert.deepEqual(r.body.files.map((f: any) => f.path).sort(), ['envs/prod/main.tf', 'envs/prod/storage.tf']);
  assert.match(r.body.files.find((f: any) => f.path.endsWith('main.tf')).content, /aws_vpc/);
  assert.deepEqual(r.body.skipped, [{ path: 'envs/prod/huge.tf', reason: 'file too large' }]);
  assert.ok(calls.every(c => c.method === 'GET' || c.url.endsWith('/user')), 'import must only read');
  const a = (await ownerPool.query(`SELECT meta FROM audit_log WHERE action = 'git.import'`)).rows[0];
  assert.equal(a.meta.files, 2);
});

test('business plan: drift checks, self-hosted agent, four-eyes approval', async () => {
  const { scheduleDrift } = await import('../src/worker.js');
  const { execute } = await import('../src/runner/execute.js');
  const u = await signup('biz@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'core', cloud: 'aws' })).body.project.id;
  const base = `/api/orgs/${u.org}/projects/${pid}`;
  await u.c.post(`${base}/versions`, { graph: { nodes: [{}] }, files: FILES, base_version: 0 });
  const envs = (await u.c.get(base)).body.environments;
  const prod = envs.find((e: any) => e.name === 'prod');
  assert.equal((await u.c.patch(`${base}/environments/${prod.id}`, { drift_hours: 6 })).status, 402);
  await paddleEvent(u.org, 'active', 'pri_biz_m');

  // a pool + agent: runs for that environment go only to the agent
  const pool = await u.c.post(`/api/orgs/${u.org}/agent-pools`, { name: 'on-prem' });
  assert.match(pool.body.token, /^bny_agent_/);
  await u.c.patch(`${base}/environments/${prod.id}`, { agent_pool_id: pool.body.id, drift_hours: 6 });
  await scheduleDrift();
  assert.equal(await runOnce(), false);                       // managed workers must not take it
  const agent = (path: string, body: any) => app.inject({ method: 'POST', url: path, payload: body, headers: { authorization: `Bearer ${pool.body.token}` } });
  const next = await agent('/api/agent/jobs/next', { name: 'box1' });
  assert.equal(next.statusCode, 200);
  const job = next.json().job;
  assert.equal(job.kind, 'drift');
  const lines: string[] = [];
  const res = await execute(job, { mode: 'local', image: '', tofuBin: 'tofu', workRoot: '/tmp/bunyaad-agent-test', timeoutMin: 5 }, l => lines.push(l));
  assert.equal((await agent(`/api/agent/runs/${job.run_id}/logs`, { name: 'box1', lines })).statusCode, 200);
  assert.equal((await agent(`/api/agent/runs/${job.run_id}/finish`, { name: 'other', ...res })).statusCode, 404);  // not its run
  assert.equal((await agent(`/api/agent/runs/${job.run_id}/finish`, { name: 'box1', ...res })).statusCode, 200);
  const r = await u.c.get(`/api/orgs/${u.org}/runs/${job.run_id}`);
  assert.equal(r.body.run.status, 'succeeded', lines.join('\n'));
  assert.equal((await agent('/api/agent/jobs/next', { name: 'box1' })).statusCode, 204);
  assert.equal((await app.inject({ method: 'POST', url: '/api/agent/jobs/next', payload: { name: 'x' }, headers: { authorization: 'Bearer bny_agent_fake' } })).statusCode, 401);

  // with two admins, nobody approves their own prod apply
  await u.c.post(`/api/orgs/${u.org}/invites`, { email: 'admin2@example.com', role: 'admin' });
  const tok = outbox.at(-1)!.text.match(/invite=([\w-]+)/)![1];
  const a2 = new Client();
  await a2.post('/api/auth/signup', { email: 'admin2@example.com', password: 'second admin pw' });
  await a2.post('/api/invites/accept', { token: tok });
  const ap = await u.c.post(`${base}/runs`, { environment: 'prod', kind: 'apply' });
  // the agent makes the plan and hands back the plan file; the server reads it
  const pj = (await agent('/api/agent/jobs/next', { name: 'box1' })).json().job;
  assert.equal(pj.phase, 'plan');
  const pres = await execute(pj, { mode: 'local', image: '', tofuBin: 'tofu', workRoot: '/tmp/bunyaad-agent-test', timeoutMin: 5 }, () => {});
  assert.ok(pres.plan);
  assert.equal((await agent(`/api/agent/runs/${pj.run_id}/plan`, { name: 'box1', plan: pres.plan!.toString('base64') })).statusCode, 200);
  const waiting = (await u.c.get(`/api/orgs/${u.org}/runs/${ap.body.run.id}`)).body.run;
  assert.equal(waiting.status, 'needs_approval');
  assert.equal((await u.c.post(`/api/orgs/${u.org}/runs/${ap.body.run.id}/approve`, { plan_sha256: waiting.plan_sha256 })).status, 403);
  assert.equal((await a2.post(`/api/orgs/${u.org}/runs/${ap.body.run.id}/approve`, { plan_sha256: waiting.plan_sha256 })).status, 200);
  assert.equal((await u.c.get(`/api/orgs/${u.org}/audit?format=csv`)).status, 200);
});

test('environment variables: encrypted, write-only secrets, passed to runs and masked in logs', async () => {
  const u = await signup('vars@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'vars', cloud: 'aws' })).body.project.id;
  const base = `/api/orgs/${u.org}/projects/${pid}`;
  const dev = (await u.c.get(base)).body.environments.find((e: any) => e.name === 'dev');
  const vurl = `${base}/environments/${dev.id}/variables`;
  let list = (await u.c.get(vurl)).body.variables;
  assert.deepEqual(list.map((v: any) => [v.name, v.sensitive, v.value]), [['state_passphrase', true, null]]);   // seeded, never returned
  assert.equal((await u.c.req('PUT', `${vurl}/api_key`, { value: 'super-secret-value-123', sensitive: true })).status, 200);
  assert.equal((await u.c.req('PUT', `${vurl}/greeting`, { value: 'salaam', sensitive: false })).status, 200);
  assert.equal((await u.c.req('PUT', `${vurl}/bad-name`, { value: 'x' })).status, 400);
  list = (await u.c.get(vurl)).body.variables;
  assert.equal(list.find((v: any) => v.name === 'greeting').value, 'salaam');
  assert.equal(list.find((v: any) => v.name === 'api_key').value, null);
  const raw = (await ownerPool.query('SELECT variables_sealed FROM environments WHERE id = $1', [dev.id])).rows[0].variables_sealed;
  assert.ok(!raw.toString().includes('super-secret'));
  const files = {
    'main.tf': 'variable "greeting" {}\nvariable "api_key" { sensitive = true }\nvariable "size" {}\nvariable "state_passphrase" { sensitive = true }\n' +
      'resource "terraform_data" "x" { input = "${var.greeting}-${var.size}" }\noutput "leak" { value = nonsensitive(var.api_key) }\n',
    'envs/dev.tfvars': 'size = "small"\n',
  };
  await u.c.post(`${base}/versions`, { graph: { nodes: [{}] }, files, base_version: 0 });
  const run = await u.c.post(`${base}/runs`, { environment: 'dev', kind: 'plan' });
  await runOnce();
  const r = await u.c.get(`/api/orgs/${u.org}/runs/${run.body.run.id}`);
  const log = r.body.logs.map((l: any) => l.line).join('\n');
  assert.equal(r.body.run.status, 'succeeded', log);
  assert.match(log, /salaam-small/);
  assert.ok(!log.includes('super-secret-value-123'), 'secret must be masked');
});

test('managed runner task: one-run token, stuck-run reaper, price snapshots', async () => {
  const { runnerToken } = await import('../src/keys.js');
  const { syncPrices } = await import('../src/worker.js');
  const { execute } = await import('../src/runner/execute.js');
  const u = await signup('ecs@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'ecs', cloud: 'aws' })).body.project.id;
  const base = `/api/orgs/${u.org}/projects/${pid}`;
  await u.c.post(`${base}/versions`, { graph: { nodes: [{}] }, files: FILES, base_version: 0 });
  const run = (await u.c.post(`${base}/runs`, { environment: 'dev', kind: 'plan' })).body.run;
  const claimed = (await ownerPool.query(`SELECT * FROM claim_run('test-ecs', NULL)`)).rows[0];
  assert.equal(claimed.run_id, run.id);
  const tok = await runnerToken(run.id, 5);
  const call = (m: string, url: string, body?: any, t = tok) => app.inject({ method: m, url, payload: body, headers: { authorization: `Bearer ${t}` } });
  const job = (await call('GET', '/api/runner/job')).json().job;
  assert.equal(job.run_id, run.id);
  assert.equal((await call('GET', '/api/runner/job', undefined, 'garbage')).statusCode, 401);
  const lines: string[] = [];
  const res = await execute(job, { mode: 'local', image: '', tofuBin: 'tofu', workRoot: '/tmp/bunyaad-ecs-test', timeoutMin: 5 }, l => lines.push(l));
  assert.equal((await call('POST', '/api/runner/logs', { lines })).statusCode, 200);
  assert.equal((await call('POST', '/api/runner/finish', res)).statusCode, 200);
  assert.equal((await call('GET', '/api/runner/job')).statusCode, 409);   // token is useless once the run ends
  assert.equal((await u.c.get(`/api/orgs/${u.org}/runs/${run.id}`)).body.run.status, 'succeeded');

  // reaper: a run whose runner vanished is failed after the timeout
  const r2 = (await u.c.post(`${base}/runs`, { environment: 'dev', kind: 'plan' })).body.run;
  await ownerPool.query(`SELECT * FROM claim_run('dead-runner', NULL)`);
  await ownerPool.query(`UPDATE runs SET started_at = now() - interval '3 hours' WHERE id = $1`, [r2.id]);
  assert.equal((await ownerPool.query('SELECT reap_runs(75) AS n')).rows[0].n, 1);
  assert.equal((await u.c.get(`/api/orgs/${u.org}/runs/${r2.id}`)).body.run.status, 'failed');

  // price sync stores a snapshot the API serves
  const { writeFileSync } = await import('node:fs');
  writeFileSync('/tmp/fake-sync.py', 'import sys,json\nout=sys.argv[sys.argv.index("--out")+1]\njson.dump({"generated_at":"2026-12-07T00:00:00+00:00","prices":{"aws":{}},"clouds":{}},open(out,"w"))\n');
  await syncPrices('/tmp/fake-sync.py');
  const p = await new Client().get('/api/prices');
  assert.equal(p.body.generated_at, '2026-12-07T00:00:00+00:00');
});

test('every table with org_id is behind row-level security; billing events are invisible without a tenant', async () => {
  const off = (await ownerPool.query(`SELECT t.tablename FROM pg_tables t JOIN pg_class k ON k.relname = t.tablename
    WHERE t.schemaname = 'public' AND NOT k.relrowsecurity
    AND EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_name = t.tablename AND c.column_name = 'org_id')`)).rows;
  assert.deepEqual(off, []);
  const org = (await ownerPool.query(`SELECT id FROM orgs LIMIT 1`)).rows[0].id;
  await ownerPool.query(`INSERT INTO billing_events (event_id, provider, org_id, type, payload) VALUES ('evt_rls', 'paddle', $1, 'x', '{}') ON CONFLICT DO NOTHING`, [org]);
  assert.equal((await appPool.query(`SELECT * FROM billing_events`)).rowCount, 0);
});

test('runner orchestrator: holds the pool secret; each job gets only a one-run token; worker never runs customer code', async () => {
  const { jobArgs, jobEnv, configFromEnv } = await import('../src/runner-orchestrator.js');
  const { runWithToken } = await import('../src/runner-task.js');
  const { localRunBlocked } = await import('../src/worker.js');
  const claim = (secret: string) => app.inject({ method: 'POST', url: '/api/runner/claim', payload: { name: 'orch-1' },
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } });
  assert.equal((await claim('wrong-secret-of-the-same-length-xx')).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/runner/claim', payload: { name: 'x' } })).statusCode, 401);
  const secret = process.env.RUNNER_POOL_SECRET!;
  const u = await signup('pool@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'pool', cloud: 'aws' })).body.project.id;
  const pbase = `/api/orgs/${u.org}/projects/${pid}`;
  await u.c.post(`${pbase}/versions`, { graph: { nodes: [{}] }, files: FILES, base_version: 0 });
  const run = (await u.c.post(`${pbase}/runs`, { environment: 'dev', kind: 'plan' })).body.run;
  const c = await claim(secret);
  assert.equal(c.statusCode, 200);
  const token = c.json().token as string;
  // what the orchestrator hands a job container: API address + one-run token, nothing else
  const cfg = { ...configFromEnv(), apiUrl: 'http://api:8080', jobApiUrl: 'http://api:8080', secret };
  const args = jobArgs(cfg, run.id), env = jobEnv(cfg);
  assert.ok(!args.join(' ').includes(secret) && !args.join(' ').includes(token), 'no secret or token in docker argv');
  assert.ok(!Object.values(env).includes(secret), 'pool secret never reaches the job');
  assert.deepEqual(Object.keys(env).filter(k => !['PATH', 'DOCKER_HOST'].includes(k)).sort(), ['BUNYAAD_URL'], 'token goes on stdin, not in env');
  for (const f of ['--read-only', '--cap-drop', 'no-new-privileges:true', '--pids-limit', '--memory', '--cpus', '--network', '--rm', '-i'])
    assert.ok(args.includes(f) || args.some(a => a.startsWith(f)), `job container uses ${f}`);
  assert.equal(args[args.indexOf('--user') + 1], '0:0');      // agent; OpenTofu itself runs as 1000
  assert.deepEqual(args.flatMap((a, i) => a === '--cap-add' ? [args[i + 1]] : []).sort(), ['CHOWN', 'KILL', 'SETGID', 'SETUID']);
  assert.ok(!args.some(a => a.includes('docker.sock')), 'no Docker socket in the job');
  // each job checks the network policy itself, against the sentinel (a stand-in for another job)
  const pa = jobArgs(cfg, run.id, '172.29.0.200');
  assert.ok(pa.includes('BUNYAAD_NET_POLICY=enforce') && pa.includes('BUNYAAD_PEER=172.29.0.200'), 'job agent enforces the policy itself');
  assert.ok(jobArgs(cfg, run.id).includes('BUNYAAD_PEER=none'), 'without a sentinel the job agent fails closed');
  // with enforcement on and no policy around it (this test host), the agent starts no customer code and fails the run
  const run2 = (await u.c.post(`${pbase}/runs`, { environment: 'dev', kind: 'plan' })).body.run;
  const t2 = (await claim(secret)).json().token as string;
  process.env.BUNYAAD_NET_POLICY = 'enforce'; process.env.BUNYAAD_PEER = '127.0.0.1';
  try {
    const r2 = await runWithToken(`http://127.0.0.1:${PORT}`, t2, { workRoot: '/tmp/bunyaad-pool-test2', allowSameUid: true });
    assert.equal(r2.ok, false);
  } finally { delete process.env.BUNYAAD_NET_POLICY; delete process.env.BUNYAAD_PEER; }
  const v2 = (await u.c.get(`/api/orgs/${u.org}/runs/${run2.id}`)).body;
  assert.equal(v2.run.status, 'failed');
  assert.equal(v2.run.summary.error, 'job network policy not in place');
  assert.ok(!v2.logs.some((l: any) => /tofu init/.test(l.line)), 'no OpenTofu command ran');
  // the job (runner-task) completes the run with the token alone
  const res = await runWithToken(`http://127.0.0.1:${PORT}`, token, { workRoot: '/tmp/bunyaad-pool-test', allowSameUid: true });
  assert.equal(res.ok, true);
  assert.equal((await u.c.get(`/api/orgs/${u.org}/runs/${run.id}`)).body.run.status, 'succeeded');
  // the worker itself never executes customer code in pool mode, nor in local mode in production
  assert.ok(localRunBlocked('pool', true));
  assert.match(localRunBlocked('local', false) ?? '', /refused in production/);
  assert.equal(localRunBlocked('local', true), null);
});
test('production protection: prod approval cannot be switched off; environment responses never carry sealed data', async () => {
  const u = await signup('prodguard@example.com');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name: 'guard', cloud: 'aws' })).body.project.id;
  const envs = (await u.c.get(`/api/orgs/${u.org}/projects/${pid}`)).body.environments;
  const prod = envs.find((e: any) => e.name === 'prod'), dev = envs.find((e: any) => e.name === 'dev');
  assert.equal(prod.requires_approval, true);
  const off = await u.c.patch(`/api/orgs/${u.org}/projects/${pid}/environments/${prod.id}`, { requires_approval: false });
  assert.equal(off.status, 403);
  assert.equal(off.body.error, 'prod_protected');
  const on = await u.c.patch(`/api/orgs/${u.org}/projects/${pid}/environments/${dev.id}`, { requires_approval: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.environment.requires_approval, true);
  assert.ok(!('variables_sealed' in on.body.environment) && !('state_lock' in on.body.environment));
});

// ---------------------------------------------------------------- reviewed-plan approvals
async function teamProject(email: string, name: string, files = FILES) {
  const u = await signup(email);
  await paddleEvent(u.org, 'active', 'pri_team_m');
  const pid = (await u.c.post(`/api/orgs/${u.org}/projects`, { name, cloud: 'aws' })).body.project.id;
  const base = `/api/orgs/${u.org}/projects/${pid}`;
  await u.c.post(`${base}/versions`, { graph: { nodes: [{}] }, files, base_version: 0 });
  const run = async (environment: string, kind = 'apply') => (await u.c.post(`${base}/runs`, { environment, kind })).body.run.id as string;
  const get = async (id: string) => (await u.c.get(`/api/orgs/${u.org}/runs/${id}`)).body;
  const approve = (id: string, body: any) => u.c.post(`/api/orgs/${u.org}/runs/${id}/approve`, body);
  return { u, pid, base, run, get, approve };
}

test('plan file: the server reads actions and prior state from the exact bytes, plain and encrypted', async () => {
  const { inspectPlan } = await import('../src/plan-file.js');
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const dir = mkdtempSync('/tmp/bny-plan-');
  writeFileSync(`${dir}/main.tf`, `variable "v" { default = "a" }
resource "terraform_data" "keep" { input = "same" }
resource "terraform_data" "upd" { input = var.v }
resource "terraform_data" "repl" { triggers_replace = [var.v] }
resource "terraform_data" "gone" { count = var.v == "a" ? 1 : 0 }
resource "terraform_data" "new" { count = var.v == "a" ? 0 : 1 }
`);
  execSync('tofu init -input=false && tofu apply -auto-approve -input=false && tofu plan -var v=b -out=p.plan -input=false', { cwd: dir, stdio: 'ignore' });
  const bytes = readFileSync(`${dir}/p.plan`);
  const info = inspectPlan(bytes);
  const shown = JSON.parse(execSync('tofu show -json p.plan', { cwd: dir }).toString());
  const want = Object.fromEntries(shown.resource_changes.filter((r: any) => !['no-op', 'read'].includes(r.change.actions.join())).map((r: any) =>
    [r.address, r.change.actions.length === 2 ? 'replace' : r.change.actions[0]]));
  assert.deepEqual(Object.fromEntries(info.changes.map(c => [c.address, c.action])), want);
  assert.deepEqual(info.counts, { create: 1, update: 1, replace: 1, delete: 1, forget: 0 });
  const st = JSON.parse(readFileSync(`${dir}/terraform.tfstate`, 'utf8'));
  assert.deepEqual(info.prior, { lineage: st.lineage, serial: st.serial });
  assert.equal(info.sha256, (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex'));

  const enc = mkdtempSync('/tmp/bny-plan-enc-');
  writeFileSync(`${enc}/main.tf`, `variable "state_passphrase" { sensitive = true }
terraform {
  encryption {
    key_provider "pbkdf2" "state" { passphrase = var.state_passphrase }
    method "aes_gcm" "state" { keys = key_provider.pbkdf2.state }
    state { method = method.aes_gcm.state }
    plan { method = method.aes_gcm.state }
  }
}
resource "terraform_data" "a" { input = "x" }
`);
  execSync('tofu init -input=false && tofu plan -out=e.plan -input=false', { cwd: enc, stdio: 'ignore', env: { ...process.env, TF_VAR_state_passphrase: 'a-long-test-passphrase-123456' } });
  const eb = readFileSync(`${enc}/e.plan`);
  assert.deepEqual(inspectPlan(eb, 'a-long-test-passphrase-123456').counts, { create: 1, update: 0, replace: 0, delete: 0, forget: 0 });
  assert.throws(() => inspectPlan(eb, 'wrong passphrase'));
});

test('reviewed plans: exact hash approval, saved-plan apply, invalidation, expiry, reject, destroy confirmation, audit', async () => {
  const { ownerPool: op } = await import('../src/db.js');
  const { seal } = await import('../src/crypto.js');
  const P = await teamProject('review@example.com', 'review');
  const { u, base } = P;

  // 1. request -> real plan -> waiting for approval of that plan
  const id = await P.run('prod');
  assert.equal(await runOnce(), true);
  let x = await P.get(id);
  assert.equal(x.run.status, 'needs_approval', x.logs.map((l: any) => l.line).join('\n'));
  assert.match(x.run.plan_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(x.run.plan_summary.changes, [{ address: 'terraform_data.web', action: 'create' }]);
  assert.ok(new Date(x.run.plan_expires_at) > new Date());
  assert.ok(!('plan_sealed' in x.run), 'plan bytes are never sent to the browser');
  assert.ok(x.logs.some((l: any) => /Nothing is applied until this exact plan is approved/.test(l.line)));
  assert.equal(await runOnce(), false, 'nothing runs while waiting for approval');

  // 2. approving another hash, or approving twice at once, does nothing harmful
  assert.equal((await P.approve(id, { plan_sha256: 'f'.repeat(64) })).body.error, 'plan_changed');
  const [a1, a2] = await Promise.all([P.approve(id, { plan_sha256: x.run.plan_sha256 }), P.approve(id, { plan_sha256: x.run.plan_sha256 })]);
  assert.deepEqual([a1.status, a2.status].sort(), [200, 409]);

  // 3. the apply uses the stored plan bytes and verifies their hash; no new plan is made
  assert.equal(await runOnce(), true);
  x = await P.get(id);
  assert.equal(x.run.status, 'succeeded', x.logs.map((l: any) => l.line).join('\n'));
  const lines = x.logs.map((l: any) => l.line).join('\n');
  assert.match(lines, new RegExp(`approved plan ${x.run.plan_sha256.slice(0, 12)}`));
  assert.equal((lines.match(/\$ tofu plan/g) ?? []).length, 1, 'exactly one plan: the reviewed one');
  assert.deepEqual(x.run.summary, { add: 1, change: 0, destroy: 0 });

  // 4. tampered plan bytes are refused by the runner (hash checked against the approved hash)
  const t = await P.run('prod');
  await runOnce();
  let tx = await P.get(t);
  if (tx.run.status === 'succeeded') {                       // no changes: make one so a plan is needed
    await u.c.post(`${base}/versions`, { graph: { nodes: [{}] }, files: { 'main.tf': FILES['main.tf'].replace('hello', 'hello2') }, base_version: 1 });
  }
  const t2 = tx.run.status === 'succeeded' ? await P.run('prod') : t;
  if (t2 !== t) await runOnce();
  tx = await P.get(t2);
  assert.equal(tx.run.status, 'needs_approval');
  assert.equal((await P.approve(t2, { plan_sha256: tx.run.plan_sha256 })).status, 200);
  const org = u.org;
  await op.query('UPDATE runs SET plan_sealed = $2 WHERE id = $1', [t2, seal(org, Buffer.from('not the approved plan'))]);
  await runOnce();
  tx = await P.get(t2);
  assert.equal(tx.run.status, 'failed');
  assert.equal(tx.run.summary.error, 'plan hash mismatch');

  // 5. a design change after the plan invalidates it
  const d = await P.run('prod');
  await runOnce();
  const dv = (await P.get(d)).run;
  assert.equal(dv.status, 'needs_approval');
  const latest = (await u.c.get(base)).body.latest.version;
  await u.c.post(`${base}/versions`, { graph: { nodes: [{}] }, files: { 'main.tf': FILES['main.tf'].replace('hello', 'hello3') }, base_version: latest });
  const inv = await P.approve(d, { plan_sha256: dv.plan_sha256 });
  assert.equal(inv.status, 409); assert.equal(inv.body.error, 'plan_invalid'); assert.match(inv.body.message, /design changed/);
  assert.equal((await P.get(d)).run.status, 'expired');

  // 6. a state change after approval (before the apply) fails the run instead of applying
  const s1 = await P.run('prod');
  await runOnce();
  const sv = (await P.get(s1)).run;
  assert.equal((await P.approve(s1, { plan_sha256: sv.plan_sha256 })).status, 200);
  const env = (await op.query(`SELECT environment_id FROM runs WHERE id = $1`, [s1])).rows[0].environment_id;
  const last = (await op.query(`SELECT * FROM state_versions WHERE environment_id = $1 ORDER BY created_at DESC LIMIT 1`, [env])).rows[0];
  const { unseal } = await import('../src/crypto.js');
  const bumped = JSON.parse(unseal(org, last.sealed).toString()); bumped.serial += 1;    // someone else wrote the state
  await op.query(`INSERT INTO state_versions (org_id, environment_id, serial, lineage, sealed) VALUES ($1,$2,$3,$4,$5)`,
    [org, env, bumped.serial, bumped.lineage, seal(org, JSON.stringify(bumped))]);
  await runOnce();
  const sf = (await P.get(s1)).run;
  assert.equal(sf.status, 'failed'); assert.match(sf.summary.error, /state changed/);

  // 7. expiry
  const e1 = await P.run('prod');
  await runOnce();
  const ev = (await P.get(e1)).run;
  await op.query(`UPDATE runs SET plan_expires_at = now() - interval '1 minute' WHERE id = $1`, [e1]);
  const ex = await P.approve(e1, { plan_sha256: ev.plan_sha256 });
  assert.equal(ex.status, 409); assert.match(ex.body.message, /expired/);

  // 8. reject
  const r1 = await P.run('prod');
  await runOnce();
  const rv = (await P.get(r1)).run;
  assert.equal((await u.c.post(`/api/orgs/${org}/runs/${r1}/reject`, { reason: 'not now' })).status, 200);
  assert.equal((await P.get(r1)).run.status, 'rejected');
  assert.equal((await P.approve(r1, { plan_sha256: rv.plan_sha256 })).status, 409);

  // 9. production destroy needs the project name typed in
  const k = await P.run('prod', 'destroy');
  await runOnce();
  const kv = (await P.get(k)).run;
  assert.equal(kv.status, 'needs_approval');
  assert.ok(kv.plan_summary.counts.delete >= 1);
  assert.ok(kv.plan_summary.warnings.some((w: any) => /destroyed/.test(w.text)));
  const noConfirm = await P.approve(k, { plan_sha256: kv.plan_sha256 });
  assert.equal(noConfirm.status, 400); assert.equal(noConfirm.body.error, 'confirm_destroy');
  assert.equal((await P.approve(k, { plan_sha256: kv.plan_sha256, confirm: 'wrong' })).status, 400);
  assert.equal((await P.approve(k, { plan_sha256: kv.plan_sha256, confirm: 'review' })).status, 200);
  await runOnce();
  const kd = (await P.get(k)).run;
  assert.equal(kd.status, 'succeeded'); assert.equal(kd.destroy_confirmed, true);

  // 10. every step is in the audit log, attributed, and without secrets
  const acts = (await op.query(`SELECT action, actor_kind, meta FROM audit_log WHERE org_id = $1 ORDER BY id`, [org])).rows;
  const names = acts.map((a: any) => a.action);
  for (const n of ['run.apply', 'run.plan_ready', 'run.approve', 'run.apply_started', 'run.succeeded', 'run.failed', 'run.plan_invalidated', 'run.reject', 'run.destroy'])
    assert.ok(names.includes(n), `audit has ${n}`);
  const approveRow = acts.find((a: any) => a.action === 'run.approve');
  assert.equal(approveRow.actor_kind, 'session'); assert.match(approveRow.meta.sha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(acts).includes('state_passphrase') && !JSON.stringify(acts).includes('hello'));
});

test('concurrent applies: only one apply or destroy per environment can be waiting or running', async () => {
  const P = await teamProject('concurrent@example.com', 'conc');
  const rs = await Promise.all([1, 2, 3].map(() => P.u.c.post(`${P.base}/runs`, { environment: 'staging', kind: 'apply' })));
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409, 409]);
  assert.equal((await P.u.c.post(`${P.base}/runs`, { environment: 'staging', kind: 'plan' })).status, 200, 'read-only plans are still allowed');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE project_id = $1 AND status = 'queued'`, [P.pid]);
});

test('runner tokens: one run only, useless after the run, expire, and cannot read another tenant', async () => {
  const { runnerToken } = await import('../src/keys.js');
  const A = await teamProject('tok-a@example.com', 'toka');
  const B = await teamProject('tok-b@example.com', 'tokb');
  const ra = await A.run('dev', 'plan'), rb = await B.run('dev', 'plan');
  const claimed = (await ownerPool.query(`SELECT * FROM claim_run('tok-test', NULL)`)).rows[0];
  const other = claimed.run_id === ra ? rb : ra;
  const call = (url: string, t: string, body?: any) => app.inject({ method: body ? 'POST' : 'GET', url, payload: body, headers: { authorization: `Bearer ${t}` } });
  const tok = await runnerToken(claimed.run_id, 5);
  const job = (await call('/api/runner/job', tok)).json().job;
  assert.equal(job.run_id, claimed.run_id);
  assert.notEqual(job.run_id, other);
  // its state token works for its own environment only
  const sp = Buffer.from(`run:${job.backend.password}`).toString('base64');
  const otherEnv = (await ownerPool.query('SELECT environment_id FROM runs WHERE id = $1', [other])).rows[0].environment_id;
  const st = await app.inject({ method: 'GET', url: `/api/state/${otherEnv}`, headers: { authorization: `Basic ${sp}` } });
  assert.ok([401, 403].includes(st.statusCode), `cross-tenant state read refused (${st.statusCode})`);
  // an expired token is refused
  const expired = await runnerToken(claimed.run_id, 0);
  await new Promise(r => setTimeout(r, 1100));
  assert.equal((await call('/api/runner/job', expired)).statusCode, 401);
  // a token cannot upload a plan for a plan-only run, and is useless once the run is finished
  assert.equal((await call('/api/runner/plan', tok, { plan: Buffer.from('x').toString('base64') })).statusCode, 409);
  assert.equal((await call('/api/runner/finish', tok, { ok: true, exitCode: 0, summary: { add: 0, change: 0, destroy: 0 } })).statusCode, 200);
  assert.equal((await call('/api/runner/job', tok)).statusCode, 409);
  assert.equal((await call('/api/runner/finish', tok, { ok: true, exitCode: 0, summary: { add: 9, change: 0, destroy: 0 } })).statusCode, 409, 'replay refused');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE id = $1 AND status = 'queued'`, [other]);
});

test('runner termination during apply: the run fails, the lock is released, the plan is not reused', async () => {
  const P = await teamProject('crash@example.com', 'crash');
  const id = await P.run('prod');
  await runOnce();
  const v = (await P.get(id)).run;
  assert.equal((await P.approve(id, { plan_sha256: v.plan_sha256 })).status, 200);
  // a runner claims the apply phase and dies holding the state lock
  await ownerPool.query(`SELECT * FROM claim_run('doomed', NULL)`);
  const env = (await ownerPool.query('SELECT environment_id FROM runs WHERE id = $1', [id])).rows[0].environment_id;
  await ownerPool.query(`UPDATE environments SET state_lock = '{"ID":"x","By":"run:${id}"}' WHERE id = $1`, [env]);
  await ownerPool.query(`UPDATE runs SET started_at = now() - interval '3 hours' WHERE id = $1`, [id]);
  await ownerPool.query('SELECT reap_runs(75)');
  assert.equal((await P.get(id)).run.status, 'failed');
  assert.equal((await ownerPool.query('SELECT state_lock FROM environments WHERE id = $1', [env])).rows[0].state_lock, null);
  assert.equal((await P.approve(id, { plan_sha256: v.plan_sha256 })).status, 409, 'a failed run cannot be approved again');
  // a new apply gets a fresh plan
  const again = await P.run('prod');
  assert.ok(again);
});

// ---------------------------------------------------------------- database isolation
test('database: FORCE RLS everywhere, definer functions run as a no-login role, no tenant context means no rows', async () => {
  const { withOrg, q } = await import('../src/db.js');
  const tenantTables = (await ownerPool.query(`SELECT c.relname, c.relforcerowsecurity AS forced FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity ORDER BY 1`)).rows;
  assert.ok(tenantTables.length >= 16);
  assert.deepEqual(tenantTables.filter((t: any) => !t.forced), [], 'every RLS table is FORCE RLS');
  // every SECURITY DEFINER function: owned by bunyaad_definer, fixed search_path
  const fns = (await ownerPool.query(`SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.proconfig FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.prosecdef`)).rows;
  assert.ok(fns.length >= 11);
  for (const f of fns) {
    assert.equal(f.owner, 'bunyaad_definer', `${f.proname} owner`);
    assert.ok((f.proconfig ?? []).some((c: string) => c.startsWith('search_path=public')), `${f.proname} search_path`);
  }
  const role = (await ownerPool.query(`SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'bunyaad_definer'`)).rows[0];
  assert.deepEqual(role, { rolcanlogin: false, rolbypassrls: false, rolsuper: false });
  const app = (await ownerPool.query(`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'bunyaad_app'`)).rows[0];
  assert.deepEqual(app, { rolbypassrls: false, rolsuper: false });
  // the app role cannot become the definer role, nor create objects
  await assert.rejects(q('SET ROLE bunyaad_definer'));
  await assert.rejects(q('CREATE TABLE public.sneaky (x int)'));
  await assert.rejects(q('CREATE FUNCTION public.sneaky() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$'));
  // no tenant context: no rows from any tenant table, and no writes
  for (const t of tenantTables) assert.equal((await q(`SELECT count(*)::int AS n FROM ${t.relname}`))[0].n, 0, `${t.relname} without tenant`);
  const anyOrg = (await ownerPool.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
  await assert.rejects(q(`INSERT INTO agent_pools (org_id, name, token_hash) VALUES ($1, 'x', 'y')`, [anyOrg]));
  // privileged functions answer only their narrow question
  assert.equal((await q('SELECT run_org($1) AS o', ['00000000-0000-0000-0000-000000000000']))[0].o, null);
  assert.equal((await q('SELECT * FROM resolve_api_token($1)', ['not-a-token'])).length, 0);
  assert.equal((await q('SELECT * FROM claim_run($1, $2)', ['x', '00000000-0000-0000-0000-000000000000'])).length, 0);
  assert.equal((await q('SELECT org_by_billing($1, $2, NULL) AS o', ['paddle', 'ctm_nobody']))[0].o, null);
});

test('database: tenant A cannot read or change tenant B rows, and pooled connections never keep a tenant', async () => {
  const { withOrg, q } = await import('../src/db.js');
  const A = await signup('dba@example.com'), B = await signup('dbb@example.com');
  const pb = (await B.c.post(`/api/orgs/${B.org}/projects`, { name: 'secret-b', cloud: 'gcp' })).body.project.id;
  await withOrg(A.org, async tx => {
    assert.equal((await tx.query('SELECT * FROM projects WHERE id = $1', [pb])).rowCount, 0);
    assert.equal((await tx.query(`UPDATE projects SET name = 'pwned' WHERE id = $1`, [pb])).rowCount, 0);
    assert.equal((await tx.query('DELETE FROM projects WHERE id = $1', [pb])).rowCount, 0);
    assert.equal((await tx.query('SELECT * FROM environments WHERE project_id = $1', [pb])).rowCount, 0);
  });
  await assert.rejects(withOrg(A.org, tx => tx.query(`INSERT INTO projects (org_id, name, cloud, region) VALUES ($1, 'planted', 'aws', 'us-east-1')`, [B.org])));
  const pa = (await A.c.post(`/api/orgs/${A.org}/projects`, { name: 'mine-a', cloud: 'aws' })).body.project.id;
  await assert.rejects(withOrg(A.org, tx => tx.query(`UPDATE projects SET org_id = $1 WHERE id = $2`, [B.org, pa])), 'cannot move a row into another tenant');
  assert.equal((await ownerPool.query('SELECT name FROM projects WHERE id = $1', [pb])).rows[0].name, 'secret-b');
  // tenant context is transaction-local: after success and after failure, pooled connections are clean
  await withOrg(A.org, async () => {});
  await assert.rejects(withOrg(A.org, async () => { throw new Error('boom'); }));
  const seen = await Promise.all(Array.from({ length: 40 }, () => q(`SELECT current_setting('app.org_id', true) AS o, (SELECT count(*)::int FROM projects) AS n`)));
  assert.ok(seen.every(r => !r[0].o && r[0].n === 0), JSON.stringify(seen.find(r => r[0].o || r[0].n)));
});

test('plan file parser: malformed, oversized, bomb-like and unsupported inputs are refused, never under-reported', async () => {
  const { inspectPlan, readZip, parsePlanProto, PlanFileError } = await import('../src/plan-file.js');
  const { deflateRawSync, crc32 } = await import('node:zlib');
  // tiny writers for hand-made zips and protobufs
  const vint = (n: number) => { const o: number[] = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return Buffer.from(o); };
  const fld = (n: number, wt: number, v: number | Buffer) => Buffer.concat([vint(n * 8 + wt), wt === 0 ? vint(v as number) : Buffer.concat([vint((v as Buffer).length), v as Buffer])]);
  const rc = (addr: string, action?: number, withChange = true) => fld(3, 2, Buffer.concat([fld(13, 2, Buffer.from(addr)), ...(withChange ? [fld(9, 2, action === undefined ? Buffer.alloc(0) : fld(1, 0, action))] : [])]));
  const tfplan = (...parts: Buffer[]) => Buffer.concat([fld(1, 0, 3), ...parts]);
  const STATE = Buffer.from(JSON.stringify({ version: 4, serial: 2, lineage: 'abc', resources: [] }));
  type E = { name: string; data: Buffer; method?: number; flags?: number; usize?: number; csize?: number; crc?: number; localName?: string; localMethod?: number; localFlags?: number; offset?: number };
  const zip = (entries: E[], o: { count?: number; cdOff?: number; prefix?: Buffer; trailing?: Buffer; comment?: string } = {}) => {
    const locals: Buffer[] = o.prefix ? [o.prefix] : [], cds: Buffer[] = []; let off = o.prefix?.length ?? 0;
    for (const e of entries) {
      const m = e.method ?? 8, body = m === 8 ? deflateRawSync(e.data) : e.data, name = Buffer.from(e.name), lname = Buffer.from(e.localName ?? e.name);
      const crc = e.crc ?? (crc32(e.data) >>> 0);
      const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(e.localFlags ?? e.flags ?? 0, 6); lh.writeUInt16LE(e.localMethod ?? m, 8);
      lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(e.csize ?? body.length, 18); lh.writeUInt32LE(e.usize ?? e.data.length, 22); lh.writeUInt16LE(lname.length, 26);
      const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(e.flags ?? 0, 8); cd.writeUInt16LE(m, 10); cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(e.csize ?? body.length, 20); cd.writeUInt32LE(e.usize ?? e.data.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(e.offset ?? off, 42);
      if (e.offset === undefined) { locals.push(lh, lname, body); off += 30 + lname.length + body.length; }
      cds.push(cd, name);
    }
    const cdBuf = Buffer.concat(cds), com = Buffer.from(o.comment ?? ''), eo = Buffer.alloc(22); eo.writeUInt32LE(0x06054b50, 0);
    eo.writeUInt16LE(o.count ?? entries.length, 8); eo.writeUInt16LE(o.count ?? entries.length, 10); eo.writeUInt32LE(cdBuf.length, 12); eo.writeUInt32LE(o.cdOff ?? off, 16);
    eo.writeUInt16LE(com.length, 20);
    return Buffer.concat([...locals, cdBuf, eo, com, o.trailing ?? Buffer.alloc(0)]);
  };
  const plan = (p: Buffer, extra: E[] = [], state: Buffer | null = STATE) => zip([{ name: 'tfplan', data: p }, ...(state ? [{ name: 'tfstate', data: state }] : []), ...extra]);
  const refused = (b: Buffer, why: RegExp) => assert.throws(() => inspectPlan(b), (e: any) => e instanceof PlanFileError && why.test(e.message), String(why));

  // a well-formed hand-made plan is read exactly, deposed objects included
  const good = inspectPlan(plan(tfplan(rc('a.x', 1), rc('a.y', 3), rc('a.z', 6), rc('a.w', 5), rc('a.r', 2), rc('a.n', 0), rc('a.f', 8))));
  assert.deepEqual(good.counts, { create: 1, update: 1, replace: 1, delete: 1, forget: 1 });
  assert.equal(good.changes.length, 5);
  assert.deepEqual(good.prior, { lineage: 'abc', serial: 2 });
  assert.equal(inspectPlan(plan(tfplan(rc('a.x', 7)))).counts.replace, 1, 'create-before-destroy counts as replace');

  // unsupported or missing actions
  refused(plan(tfplan(rc('a.x', 4))), /unsupported action \(4\)/);
  refused(plan(tfplan(rc('a.x', 99))), /unsupported action/);
  refused(plan(tfplan(rc('a.x', undefined, false))), /has no change/);
  refused(plan(tfplan(fld(3, 2, fld(9, 2, fld(1, 0, 1))))), /valid address/);
  // plan format and protobuf structure
  refused(plan(Buffer.concat([fld(1, 0, 2), rc('a.x', 1)])), /unsupported plan format version 2/);
  refused(plan(rc('a.x', 1)), /version missing/);
  refused(plan(Buffer.concat([fld(1, 0, 3), Buffer.from([0x1a, 0x7f, 0x01])])), /out of bounds/);
  refused(plan(Buffer.concat([fld(1, 0, 3), Buffer.from([0x1b])])), /wire type 3/);
  refused(plan(Buffer.concat([fld(1, 0, 3), Buffer.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])])), /varint/);
  refused(plan(Buffer.concat([fld(1, 0, 3), fld(3, 0, 5)])), /bad resource change field/);
  // prior state
  refused(plan(tfplan(rc('a.x', 1)), [], null), /no prior state/);
  refused(plan(tfplan(rc('a.x', 1)), [], Buffer.from('{"serial":1}')), /lineage\/serial/);
  refused(plan(tfplan(rc('a.x', 1)), [], Buffer.from('not json')), /not readable/);
  refused(plan(tfplan(rc('a.x', 1)), [], Buffer.from('{"serial":3,"lineage":""}')), /serial but no lineage/);
  // zip structure
  refused(Buffer.from('definitely not a zip file at all, just text'), /not a zip/);
  // ambiguous or inconsistent archives: every reader must see the same bytes the server reviewed
  const tp = tfplan(rc('a.x', 1));
  refused(plan(tp, [], STATE).subarray(0, 0), /impossible size/);
  refused(zip([{ name: 'tfplan', data: tp, localName: 'tfplax' }, { name: 'tfstate', data: STATE }]), /local name disagrees/);
  refused(zip([{ name: 'tfplan', data: tp, localMethod: 0 }, { name: 'tfstate', data: STATE }]), /disagrees with the directory/);
  refused(zip([{ name: 'tfplan', data: tp, localFlags: 0x800 }, { name: 'tfstate', data: STATE }]), /disagrees with the directory/);
  refused(zip([{ name: 'tfplan', data: tp, crc: 12345 }, { name: 'tfstate', data: STATE }]), /CRC/);
  refused(zip([{ name: 'tfplan', data: tp }, { name: 'tfstate', data: STATE }], { prefix: Buffer.from('PK-hidden-prefix') }), /data before|between entries|local header/);
  refused(zip([{ name: 'tfplan', data: tp }, { name: 'tfstate', data: STATE }], { trailing: Buffer.from('extra') }), /not a zip|end record/);
  refused(zip([{ name: 'tfplan', data: tp }, { name: 'tfstate', data: STATE }], { comment: 'hello' }), /comment|end record/);
  refused(zip([{ name: 'tfplan', data: tp }, { name: 'tfstate', data: STATE }, { name: 'shadow', data: tp, offset: 0 }]), /overlap|local name/);
  refused(zip([{ name: 'tfplan', data: tp }, { name: 'tfstate', data: STATE }, { name: '../evil', data: tp }]), /entry name/);
  refused(zip([{ name: 'tfplan', data: tp, flags: 0x4 }, { name: 'tfstate', data: STATE }]), /unsupported zip flags/);
  refused(zip([{ name: 'tfplan', data: tp, flags: 0x8 }, { name: 'tfstate', data: STATE }]), /data descriptor|disagree/);
  refused(Buffer.alloc(10), /impossible size/);
  const g = plan(tfplan(rc('a.x', 1)));
  refused(g.subarray(0, g.length - 30), /not a zip|out of bounds|bad zip/);
  refused(zip([{ name: 'tfplan', data: tfplan() }, { name: 'tfplan', data: tfplan() }]), /duplicate/);
  refused(zip([{ name: 'tfplan', data: tfplan(), flags: 1 }]), /encrypted zip entry/);
  refused(zip([{ name: 'tfplan', data: tfplan(), method: 12 }]), /unsupported zip compression/);
  refused(zip([{ name: 'tfplan', data: tfplan() }], { count: 5 }), /bad zip directory|out of bounds/);
  refused(zip([{ name: 'tfplan', data: tfplan() }], { cdOff: 999999 }), /does not end at the end record|out of bounds/);
  refused(zip([{ name: 'tfplan', data: tfplan(), usize: 999 }]), /wrong size|ratio|decompress/);
  refused(zip([{ name: 'tfplan', data: tfplan(), method: 0, csize: 3 }]), /mismatched sizes/);
  // decompression bomb: 60 MB of zeros deflates to ~60 KB
  refused(zip([{ name: 'tfplan', data: Buffer.alloc(60 * 1024 * 1024) }]), /ratio too high/);
  // oversized file
  refused(Buffer.concat([g, Buffer.alloc(26 * 1024 * 1024)]), /impossible size|too large/);
  assert.throws(() => readZip(Buffer.alloc(30 * 1024 * 1024)), PlanFileError);
  void parsePlanProto;

  // through the API: a refused plan fails the run and can never be approved
  const P = await teamProject('badplan@example.com', 'badplan');
  const rid = await P.run('prod');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued' AND id <> $1`, [rid]);
  const claimed = (await ownerPool.query(`SELECT * FROM claim_run('badplan', NULL)`)).rows[0];
  assert.equal(claimed.run_id, rid);
  const { runnerToken } = await import('../src/keys.js');
  const tok = await runnerToken(rid, 5);
  const up = await app.inject({ method: 'POST', url: '/api/runner/plan', payload: { plan: plan(tfplan(rc('aws_db_instance.main', 4))).toString('base64') }, headers: { authorization: `Bearer ${tok}` } });
  assert.equal(up.json().status, 'failed');
  const x = await P.get(rid);
  assert.equal(x.run.status, 'failed'); assert.match(x.run.summary.error, /unsupported action/);
  assert.equal((await P.approve(rid, { plan_sha256: 'a'.repeat(64) })).status, 409);
});

test('cloud identity: plan gets a read-only role bound to phase:plan, apply gets the write role only after approval (AWS trust emulated)', async () => {
  const { createLocalJWKSet, jwtVerify } = await import('jose');
  const { runnerToken } = await import('../src/keys.js');
  const P = await teamProject('ident@example.com', 'ident');
  const envs = (await P.u.c.get(P.base)).body.environments;
  const dev = envs.find((e: any) => e.name === 'dev');
  const WRITE = 'arn:aws:iam::123456789012:role/bunyaad-apply', READ = 'arn:aws:iam::123456789012:role/bunyaad-plan';
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued'`);

  // write role alone: refused when saved, and an environment saved that way before (legacy row) cannot plan
  assert.equal((await P.u.c.patch(`${P.base}/environments/${dev.id}`, { cloud_auth: { aws_role_arn: WRITE } })).status, 400);
  await ownerPool.query(`UPDATE environments SET cloud_auth = $2 WHERE id = $1`, [dev.id, { aws_role_arn: WRITE }]);
  const r0 = await P.run('dev', 'plan');
  await runOnce();
  const x0 = (await P.get(r0)).run;
  assert.equal(x0.status, 'failed'); assert.match(x0.summary.error, /no read-only plan identity/);
  // the plan identity must differ from the write identity
  assert.equal((await P.u.c.patch(`${P.base}/environments/${dev.id}`, { cloud_auth: { aws_role_arn: WRITE, aws_plan_role_arn: WRITE } })).status, 400);
  assert.equal((await P.u.c.patch(`${P.base}/environments/${dev.id}`, { cloud_auth: { aws_role_arn: WRITE, aws_plan_role_arn: READ } })).status, 200);

  const jwks = createLocalJWKSet((await app.inject({ method: 'GET', url: '/.well-known/jwks.json' })).json());
  const jobFor = async (rid: string) => {
    await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued' AND id <> $1`, [rid]);
    const c = (await ownerPool.query(`SELECT * FROM claim_run('ident', NULL)`)).rows[0];
    assert.equal(c.run_id, rid);
    return (await app.inject({ method: 'GET', url: '/api/runner/job', headers: { authorization: `Bearer ${await runnerToken(rid, 5)}` } })).json().job;
  };
  // plan phase of an apply: read-only role only; the write role is not in the job at all
  const rid = await P.run('dev', 'apply');
  const pj = await jobFor(rid);
  assert.equal(pj.phase, 'plan');
  assert.equal(pj.cloud_auth.aws_role_arn, READ);
  assert.ok(!JSON.stringify(pj).includes('bunyaad-apply'), 'write role never reaches the plan phase');
  const pc = (await jwtVerify(pj.oidc.token, jwks, { issuer: process.env.PUBLIC_URL, audience: 'sts.amazonaws.com' })).payload;
  const slug = (await ownerPool.query(`SELECT slug FROM orgs WHERE id = $1`, [P.u.org])).rows[0].slug;
  assert.equal(pc.sub, `org:${slug}:project:ident:env:dev:phase:plan`);
  assert.equal(pc.phase, 'plan');

  // a local stand-in for AWS STS + IAM: exact-subject trust policies and a read-only permission set
  const roles: Record<string, { sub: string; allow: RegExp }> = {
    [READ]: { sub: `org:${slug}:project:ident:env:dev:phase:plan`, allow: /^(ec2:Describe|s3:Get|s3:List|iam:Get)/ },
    [WRITE]: { sub: `org:${slug}:project:ident:env:dev:phase:apply`, allow: /.*/ },
  };
  const assume = async (token: string, role: string) => {
    const { payload } = await jwtVerify(token, jwks, { issuer: process.env.PUBLIC_URL, audience: 'sts.amazonaws.com' });
    if (payload.sub !== roles[role].sub) throw new Error('AccessDenied: not authorized to perform sts:AssumeRoleWithWebIdentity');
    return (action: string) => roles[role].allow.test(action);
  };
  const planCan = await assume(pj.oidc.token, READ);
  assert.equal(planCan('ec2:DescribeInstances'), true);
  assert.equal(planCan('s3:DeleteBucket'), false, 'plan identity cannot write');
  assert.equal(planCan('ec2:RunInstances'), false);
  await assert.rejects(assume(pj.oidc.token, WRITE), /AccessDenied/, 'plan token cannot assume the apply role');

  // hand back a real plan, then the apply phase gets the write role with a phase:apply token
  const { execute } = await import('../src/runner/execute.js');
  const res = await execute(pj, { mode: 'local', image: '', tofuBin: 'tofu', workRoot: '/tmp/bunyaad-ident', timeoutMin: 5 }, () => {});
  const up = await app.inject({ method: 'POST', url: '/api/runner/plan', payload: { plan: res.plan!.toString('base64') }, headers: { authorization: `Bearer ${await runnerToken(rid, 5)}` } });
  assert.equal(up.json().status, 'queued');                     // dev: approved automatically, apply phase next
  const aj = await jobFor(rid);
  assert.equal(aj.phase, 'apply');
  assert.equal(aj.cloud_auth.aws_role_arn, WRITE);
  assert.ok(!('aws_plan_role_arn' in aj.cloud_auth));
  const ac = (await jwtVerify(aj.oidc.token, jwks, { issuer: process.env.PUBLIC_URL, audience: 'sts.amazonaws.com' })).payload;
  assert.equal(ac.sub, `org:${slug}:project:ident:env:dev:phase:apply`);
  const applyCan = await assume(aj.oidc.token, WRITE);
  assert.equal(applyCan('s3:DeleteBucket'), true);
  await assert.rejects(assume(aj.oidc.token, READ), /AccessDenied/, 'tokens are bound to one phase');
  // another environment's token is useless here
  const stg = envs.find((e: any) => e.name === 'staging');
  await P.u.c.patch(`${P.base}/environments/${stg.id}`, { cloud_auth: { aws_role_arn: WRITE, aws_plan_role_arn: READ } });
  const r2 = await P.run('staging', 'plan');
  const sj = await jobFor(r2);
  await assert.rejects(assume(sj.oidc.token, READ), /AccessDenied/, 'staging token cannot use the dev plan role');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status IN ('queued','running')`);

  // Oracle / DigitalOcean: no federated read-only identity, so managed applies are refused
  const oci = (await P.u.c.post(`/api/orgs/${P.u.org}/projects`, { name: 'oci-x', cloud: 'oci' })).body.project.id;
  await P.u.c.post(`/api/orgs/${P.u.org}/projects/${oci}/versions`, { graph: { nodes: [{}] }, files: FILES, base_version: 0 });
  const o = await P.u.c.post(`/api/orgs/${P.u.org}/projects/${oci}/runs`, { environment: 'dev', kind: 'apply' });
  assert.equal(o.status, 400); assert.equal(o.body.error, 'unsupported_managed');
  const op = await P.u.c.post(`/api/orgs/${P.u.org}/projects/${oci}/runs`, { environment: 'dev', kind: 'plan' });
  assert.equal(op.status, 400, 'plans too: they would need customer keys'); assert.equal(op.body.error, 'unsupported_managed');
});

test('managed runs: no alternative to the phase-bound identity (stored keys, provider credentials, credential files, ambient SDK config)', async () => {
  const { credentialProblems, credentialVariable } = await import('../src/credential-guard.js');
  const { writeFileSync } = await import('node:fs');
  const { identityFor } = await import('../src/runs.js');
  const { runnerToken } = await import('../src/keys.js');
  const P = await teamProject('nokeys@example.com', 'nokeys');
  const envs = (await P.u.c.get(P.base)).body.environments;
  const dev = envs.find((e: any) => e.name === 'dev');
  const WRITE = 'arn:aws:iam::123456789012:role/bunyaad-apply', READ = 'arn:aws:iam::123456789012:role/bunyaad-plan';
  const patch = (cloud_auth: object) => P.u.c.patch(`${P.base}/environments/${dev.id}`, { cloud_auth });
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued'`);

  // identities come in complete pairs
  assert.equal((await patch({ aws_plan_role_arn: READ })).status, 400, 'a plan identity needs an apply identity');
  assert.equal((await patch({ aws_role_arn: WRITE })).status, 400, 'an apply identity needs a plan identity');
  assert.equal((await patch({ gcp_workload_provider: 'projects/1/locations/global/workloadIdentityPools/p/providers/q', gcp_service_account: 'apply-sa@proj-123.iam.gserviceaccount.com', gcp_plan_service_account: 'plan-sa@proj-123.iam.gserviceaccount.com' })).status, 400, 'GCP fields on an AWS project');
  const { cloudAuthProblems } = await import('../src/routes/projects.js');
  assert.match(cloudAuthProblems({ gcp_service_account: 'a-sa1@proj-123.iam.gserviceaccount.com', gcp_plan_service_account: 'p-sa1@proj-123.iam.gserviceaccount.com' }).join(), /provider is required/);
  assert.match(cloudAuthProblems({ gcp_workload_provider: 'x', gcp_service_account: 'someone@gmail.com', gcp_plan_service_account: 'p-sa1@proj-123.iam.gserviceaccount.com' }).join(), /service account email/);
  assert.match(cloudAuthProblems({ azure_client_id: 'a', azure_plan_client_id: 'b' }).join(), /tenant ID and subscription ID/);
  assert.deepEqual(cloudAuthProblems({ azure_client_id: 'a', azure_plan_client_id: 'b', azure_tenant_id: 't', azure_subscription_id: 's' }), []);
  assert.ok('error' in identityFor({ aws_plan_role_arn: READ }, 'apply'), 'apply never runs on the plan identity');
  assert.equal((await patch({ aws_role_arn: WRITE, aws_plan_role_arn: READ })).status, 200);

  // stored variables: credential names and credential values are refused for managed environments
  const putVar = (name: string, value: string) => P.u.c.put(`${P.base}/environments/${dev.id}/variables/${name}`, { value, sensitive: true });
  for (const [n, v] of [['aws_secret_access_key', 'x'], ['AWS_ACCESS_KEY_ID', 'x'], ['innocent', 'AKIAIOSFODNN7EXAMPLE'], ['blob', '{"type": "service_account", "private_key_id": "1"}'],
    ['ARM_CLIENT_SECRET', 'x'], ['azure_thing', 'abc8Q~abcdefghijklmnopqrstuvwxyz0123456'], ['do_token', 'x'], ['google_credentials', '{}']] as const) {
    const res = await putVar(n, v);
    assert.equal(res.status, 400, `${n} refused`); assert.equal(res.body.error, 'static_credentials');
  }
  assert.equal((await putVar('db_password', 'correct horse battery staple')).status, 200, 'ordinary secrets are fine');
  assert.equal((await putVar('instance_type', 't3.micro')).status, 200);

  // project files: provider credentials, role chaining, credential files and committed keys are refused
  const bad: Record<string, Record<string, string>> = {
    'static keys': { 'main.tf': 'provider "aws" {\n  region     = "us-east-1"\n  access_key = var.k\n  secret_key = var.s\n}\n' },
    'profile': { 'main.tf': 'provider "aws" {\n  profile = "admin"\n}\n' },
    'role chaining': { 'main.tf': 'provider "aws" {\n  alias = "w"\n  assume_role {\n    role_arn = "arn:aws:iam::1:role/w"\n  }\n}\n' },
    'shared credentials file': { 'main.tf': 'provider "aws" {\n  shared_credentials_files = ["creds"]\n}\n' },
    'azure secret': { 'main.tf': 'provider "azurerm" {\n  features {}\n  client_secret = var.x\n}\n' },
    'azure cli': { 'p.tf.json': JSON.stringify({ provider: { azurerm: [{ features: {}, use_cli: true }] } }) },
    'gcp key': { 'main.tf': 'provider "google" {\n  credentials = file("sa.json")\n}\n' },
    'gcp impersonation': { 'main.tf': 'provider "google" {\n  impersonate_service_account = "w@p.iam.gserviceaccount.com"\n}\n' },
    'credentials file': { 'main.tf': '', '.aws/credentials': '[default]\naws_access_key_id = x\n' },
    'key in tfvars': { 'main.tf': '', 'envs/dev.tfvars': 'thing = "AKIAIOSFODNN7EXAMPLE"\n' },
    'bunyaad dir': { 'main.tf': '', '.bunyaad/home/.aws/config': '[default]' },
  };
  for (const [why, files] of Object.entries(bad)) assert.ok(credentialProblems(files).length > 0, why);
  // not fooled by comments, strings or heredocs, and ordinary providers pass
  assert.deepEqual(credentialProblems({ 'main.tf': '# provider "aws" { access_key = "x" }\nprovider "aws" {\n  region = "eu-west-1"\n  default_tags {\n    tags = { profile = "web" }\n  }\n}\nlocals {\n  doc = <<EOT\nprovider "aws" { secret_key = 1 }\nEOT\n}\n' }), []);
  assert.ok(credentialProblems({ 'main.tf': 'provider "aws" {\n  description = "}"\n  access_key = "x"\n}\n' }).length > 0, 'a brace in a string cannot end the block early');
  assert.equal(credentialVariable('ssh_public_key', 'ssh-ed25519 AAAAC3Nz'), null);

  // through the API: refused at request time, and again when a runner claims the run (files changed underneath)
  const vbase = `${P.base}/versions`;
  let cur = 1;
  const save = async (files: Record<string, string>) => { const r = await P.u.c.post(vbase, { graph: { nodes: [{}] }, files, base_version: cur }); if (r.status === 200) cur = r.body.version.version; return r; };
  const sv = await save(bad['static keys']);
  assert.equal(sv.status, 200, JSON.stringify(sv.body));
  const refused = await P.u.c.post(`${P.base}/runs`, { environment: 'dev', kind: 'plan' });
  assert.equal(refused.status, 400); assert.equal(refused.body.error, 'static_credentials');
  await save(FILES);
  const rid = await P.run('dev', 'plan');
  const vid = (await ownerPool.query('SELECT version_id FROM runs WHERE id = $1', [rid])).rows[0].version_id;
  await ownerPool.query(`UPDATE design_versions SET files = $2 WHERE id = $1`, [vid, { ...FILES, 'creds.tf': 'provider "aws" {\n  access_key = "AKIAIOSFODNN7EXAMPLE"\n}\n' }]);
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued' AND id <> $1`, [rid]);
  assert.equal((await ownerPool.query(`SELECT * FROM claim_run('nokeys', NULL)`)).rows[0].run_id, rid);
  const jr = await app.inject({ method: 'GET', url: '/api/runner/job', headers: { authorization: `Bearer ${await runnerToken(rid, 5)}` } });
  assert.notEqual(jr.statusCode, 200, 'no job is handed out');
  const failed = (await P.get(rid)).run;
  assert.equal(failed.status, 'failed'); assert.match(failed.summary.error, /short-lived cloud identity/);

  // the managed job's process environment: only the OIDC identity; no shared files, CLI logins or metadata
  await save(FILES);                                          // a clean version again
  const rid2 = await P.run('dev', 'plan');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued' AND id <> $1`, [rid2]);
  await ownerPool.query(`SELECT * FROM claim_run('nokeys', NULL)`);
  const job = (await app.inject({ method: 'GET', url: '/api/runner/job', headers: { authorization: `Bearer ${await runnerToken(rid2, 5)}` } })).json().job;
  assert.equal(job.managed, true);
  const { execute } = await import('../src/runner/execute.js');
  const fake = '/tmp/bunyaad-fake-tofu.sh';
  writeFileSync(fake, '#!/bin/sh\nenv | sed "s/^/ENV /"\necho "PWD $(pwd)"\nexit 0\n', { mode: 0o755 });
  const lines: string[] = [];
  await execute(job, { mode: 'local', image: '', tofuBin: fake, workRoot: '/tmp/bunyaad-nokeys', timeoutMin: 1 }, l => lines.push(l));
  const env = Object.fromEntries(lines.filter(l => l.startsWith('ENV ')).map(l => { const t = l.slice(4); const i = t.indexOf('='); return [t.slice(0, i), t.slice(i + 1)]; }));
  const pwd = lines.find(l => l.startsWith('PWD '))!.slice(4);
  assert.equal(env.AWS_ROLE_ARN, READ, 'the plan identity, via OIDC');
  assert.ok(env.AWS_WEB_IDENTITY_TOKEN_FILE);
  assert.equal(env.AWS_SHARED_CREDENTIALS_FILE, '/dev/null'); assert.equal(env.AWS_CONFIG_FILE, '/dev/null');
  assert.equal(env.AWS_EC2_METADATA_DISABLED, 'true'); assert.equal(env.ARM_USE_CLI, 'false'); assert.equal(env.ARM_USE_MSI, 'false');
  assert.equal(env.TF_CLI_CONFIG_FILE, '/dev/null');
  assert.notEqual(env.HOME, pwd, 'HOME is not the project workspace');
  assert.ok(env.HOME.startsWith(pwd + '/.bunyaad/'), 'HOME is an empty Bunyaad-owned directory');
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'ARM_CLIENT_SECRET', 'GOOGLE_CREDENTIALS'])
    assert.ok(!(k in env), `${k} is not set`);
  assert.ok(!Object.keys(env).some(k => /^TF_VAR_.*(secret|access_key|token)/i.test(k)), 'no credential variables reach OpenTofu');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status IN ('queued','running')`);
});

test('credential guard: adversarial inputs for every provider authentication path', async () => {
  const { credentialProblems, credentialVariable, providerBlocks } = await import('../src/credential-guard.js');
  const { scanWorkspace } = await import('../src/runner/execute.js');
  const fs = await import('node:fs');
  const tf = (body: string) => ({ 'main.tf': body });
  const refused = (files: Record<string, string>, why: string) => assert.ok(credentialProblems(files).length > 0, `refused: ${why}`);
  const clean = (files: Record<string, string>, why: string) => assert.deepEqual(credentialProblems(files), [], `clean: ${why}`);
  const blk = (prov: string, inner: string) => `provider "${prov}" {\n  ${inner}\n}\n`;

  // every authentication setting of every guarded provider, in HCL and in JSON
  const paths: [string, string, string][] = [
    ['aws', 'access_key', '= var.k'], ['aws', 'secret_key', '= var.s'], ['aws', 'token', '= var.t'], ['aws', 'profile', '= "admin"'],
    ['aws', 'shared_credentials_files', '= ["c"]'], ['aws', 'shared_config_files', '= ["c"]'], ['aws', 'shared_credentials_file', '= "c"'],
    ['aws', 'assume_role', '{\n    role_arn = "arn:aws:iam::1:role/w"\n  }'], ['aws', 'assume_role_with_web_identity', '{\n    role_arn = "x"\n    web_identity_token_file = "/t"\n  }'],
    ['aws', 'sts_endpoint', '= "https://evil"'], ['aws', 'ec2_metadata_service_endpoint', '= "http://evil"'],
    ['awscc', 'access_key', '= var.k'], ['awscc', 'assume_role', '{\n    role_arn = "x"\n  }'],
    ['azurerm', 'client_secret', '= var.s'], ['azurerm', 'client_certificate', '= var.c'], ['azurerm', 'client_certificate_path', '= "c.pfx"'],
    ['azurerm', 'client_certificate_password', '= var.p'], ['azurerm', 'client_id', '= "other"'], ['azurerm', 'client_id_file_path', '= "f"'],
    ['azurerm', 'client_secret_file_path', '= "f"'], ['azurerm', 'use_cli', '= true'], ['azurerm', 'use_msi', '= true'], ['azurerm', 'msi_endpoint', '= "http://x"'],
    ['azurerm', 'oidc_token', '= var.t'], ['azurerm', 'oidc_token_file_path', '= "/t"'], ['azurerm', 'oidc_request_token', '= var.t'], ['azurerm', 'oidc_request_url', '= "u"'],
    ['azurerm', 'use_aks_workload_identity', '= true'], ['azurerm', 'auxiliary_tenant_ids', '= ["t"]'], ['azurerm', 'ado_pipeline_service_connection_id', '= "x"'],
    ['azuread', 'client_secret', '= var.s'], ['azuread', 'use_cli', '= true'], ['azapi', 'use_msi', '= true'], ['azapi', 'client_certificate_path', '= "c"'],
    ['google', 'credentials', '= file("sa.json")'], ['google', 'access_token', '= var.t'], ['google', 'impersonate_service_account', '= "w@p.iam.gserviceaccount.com"'],
    ['google', 'impersonate_service_account_delegates', '= ["d"]'], ['google', 'external_credentials', '{\n    audience = "a"\n  }'],
    ['google-beta', 'credentials', '= var.c'], ['google-beta', 'access_token', '= var.t'],
  ];
  for (const [prov, attr, val] of paths) {
    refused(tf(blk(prov, `${attr} ${val}`)), `${prov}.${attr}`);
    refused(tf(`provider ${prov.includes('-') ? `"${prov}"` : prov} {\n  alias = "x"\n  ${attr} ${val}\n}\n`), `${prov}.${attr} (bare label, alias)`);
    refused(tf(`provider "${prov}" {\r\n\t${attr}${val.startsWith('=') ? val.replace(' ', '') : ' ' + val}\r\n}\r\n`), `${prov}.${attr} (CRLF, tabs, no spaces)`);
    const jv = val.startsWith('{') ? {} : 'x';
    refused({ 'p.tf.json': JSON.stringify({ provider: { [prov]: { [attr]: jv } } }) }, `${prov}.${attr} (JSON object)`);
    refused({ 'p.tf.json': JSON.stringify({ provider: { [prov]: [{ alias: 'a' }, { alias: 'b', [attr]: jv }] } }) }, `${prov}.${attr} (JSON list of blocks)`);
    refused({ 'p.tf.json': JSON.stringify({ provider: [{ [prov]: { [attr]: jv } }] }) }, `${prov}.${attr} (JSON list of providers)`);
  }
  refused(tf('provider "aws" {\n  dynamic "assume_role" {\n    for_each = [1]\n    content {\n      role_arn = "x"\n    }\n  }\n}\n'), 'dynamic assume_role');
  refused(tf('provider "google" {\n  dynamic external_credentials {\n    for_each = [1]\n    content {}\n  }\n}\n'), 'dynamic external_credentials, bare label');

  // evasion: strings, interpolations, directives, comments and heredocs before the real provider block
  const realAws = 'provider "aws" {\n  access_key = "x"\n}\n';
  for (const prefix of [
    'locals {\n  a = "${"}"}"\n}\n',                          // a brace inside a string inside an interpolation
    'locals {\n  a = "${ {k = "}"}["k"] }"\n}\n',            // object constructor with a string brace in an interpolation
    'locals {\n  a = "%{ if true }}%{ endif }"\n}\n',        // template directive
    'locals {\n  a = "$${"\n}\n',                              // escaped interpolation
    'locals {\n  a = "\\"}"\n}\n',                             // escaped quote
    '/* } } } provider "aws" { */\n',                         // braces in a block comment
    'locals {\n  doc = <<EOT\n}}} "\nEOT\n}\n',               // braces and a quote in a heredoc
    'locals {\n  doc = <<-EOT\n  "${"}"}"\n  EOT\n}\n',        // indented heredoc
    '# }\n// }\n',                                            // braces in line comments
  ]) refused(tf(prefix + realAws), `provider after: ${JSON.stringify(prefix).slice(0, 40)}`);
  refused(tf('provider "aws" {\n  description = "}"\n  access_key = "x"\n}\n'), 'a brace in a string cannot end the block early');
  refused(tf('provider "aws" {\n  tags = { a = "}" }\n  profile = "p"\n}\n'), 'a brace in a nested string cannot end the block early');

  // malformed configuration is never treated as clean
  for (const bad of ['provider "aws" {\n  region = "x\n}\n', 'provider "aws" {\n  region = "x"\n', 'locals {\n  doc = <<EOT\nnever ends\n', 'provider "aws" {\n  /* never closed\n}\n', 'resource "x" "y" {\n}}\n'])
    refused(tf(bad), `malformed: ${JSON.stringify(bad).slice(0, 40)}`);
  refused({ 'p.tf.json': '{"provider": ' }, 'malformed JSON');

  // what must stay allowed
  clean(tf('# provider "aws" { access_key = "x" }\nprovider "aws" {\n  region = "eu-west-1"\n  default_tags {\n    tags = { profile = "web", token = "t" }\n  }\n}\nlocals {\n  doc = <<EOT\nprovider "aws" { secret_key = 1 }\nEOT\n  s = "provider \\"aws\\" { access_key = 1 }"\n}\n'), 'comments, nested tags, heredocs, strings');
  clean(tf('provider "kubernetes" {\n  token = var.k8s_token\n}\nprovider "azurerm" {\n  features {}\n  subscription_id = var.sub\n}\nprovider "google" {\n  project = "p"\n  region = "r"\n}\n'), 'other providers and ordinary settings');
  clean({ 'm.tf.json': JSON.stringify({ provider: { aws: { region: 'us-east-1' } } }) }, 'JSON with a region');
  assert.deepEqual(providerBlocks('provider aws {\n  region = "x"\n}\nprovider "google" {}\n').map(b => b[0]), ['aws', 'google']);

  // variables and tfvars: names and values for every cloud
  for (const [n, v] of [['aws_access_key_id', 'x'], ['secret_key', 'x'], ['AWS_SESSION_TOKEN', 'x'], ['x', 'ASIAIOSFODNN7EXAMPLE'], ['arm_client_secret', 'x'],
    ['client_certificate_password', 'x'], ['y', 'abc8Q~abcdefghijklmnopqrstuvwxyz0123456'], ['google_credentials', '{}'], ['z', '{"type":"service_account"}'],
    ['w', '{"type": "external_account"}'], ['t', 'ya29.a0AfH6SMBabcdefghijklmnopqrstuvwxyz'], ['bearer', 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eHh4eHgifQ.c2lnbmF0dXJlLXZhbHVl'],
    ['do_token', 'x'], ['q', 'dop_v1_' + 'a'.repeat(64)]] as const)
    assert.ok(credentialVariable(n, v), `variable ${n}`);
  refused({ 'main.tf': '', 'envs/dev.auto.tfvars': 'aws_secret_access_key = <<EOT\nabc\nEOT\n' }, 'heredoc value in tfvars');
  refused({ 'main.tf': '', 'x.tfvars.json': JSON.stringify({ client_secret: 'x' }) }, 'tfvars JSON');
  for (const f of ['.aws/credentials', '.aws/config', '.azure/msal_token_cache.json', '.config/gcloud/application_default_credentials.json', '.terraformrc', 'terraform.rc',
    'modules/x/credentials.json', '.terraform.d/credentials.tfrc.json', '.oci/config'])
    refused({ 'main.tf': '', [f]: '{}' }, `credential file ${f}`);

  // downloaded modules (after init): a module configuring credentials, a symbolic link, and a clean workspace
  const ws = fs.mkdtempSync('/tmp/bny-ws-');
  fs.writeFileSync(`${ws}/main.tf`, 'module "m" {\n  source = "git::https://example.com/m.git"\n}\n');
  fs.mkdirSync(`${ws}/.terraform/modules/m`, { recursive: true });
  fs.mkdirSync(`${ws}/.terraform/providers/registry`, { recursive: true });
  fs.writeFileSync(`${ws}/.terraform/providers/registry/blob.tf`, 'provider "aws" { access_key = "ignored: provider binaries are not configuration" }');
  assert.deepEqual(scanWorkspace(ws, undefined, { 'main.tf': 'provider "aws" {\n  region = "x"\n}\n' }), [], 'clean workspace');
  assert.match(scanWorkspace(ws, undefined, { 'main.tf': 'provider "aws" {\n  profile = "x"\n}\n' }).join(), /sets "profile"/, 'project files are checked again');
  fs.writeFileSync(`${ws}/.terraform/modules/m/main.tf`, 'provider "aws" {\n  assume_role {\n    role_arn = "arn:aws:iam::1:role/admin"\n  }\n}\n');
  assert.match(scanWorkspace(ws).join(), /\.terraform\/modules\/m\/main\.tf: provider "aws" sets "assume_role"/);
  fs.rmSync(`${ws}/.terraform/modules/m/main.tf`);
  fs.symlinkSync('/etc/hostname', `${ws}/.terraform/modules/m/main.tf`);
  assert.match(scanWorkspace(ws).join(), /symbolic links are not allowed/);
  fs.rmSync(ws, { recursive: true, force: true });
});

test('credential guard call sites: saved, requested, claimed; a pool switch cannot skip it; self-hosted is separate', async () => {
  const { runnerToken } = await import('../src/keys.js');
  const P = await teamProject('nokeys2@example.com', 'nokeys2');
  const envs = (await P.u.c.get(P.base)).body.environments;
  const dev = envs.find((e: any) => e.name === 'dev'), stg = envs.find((e: any) => e.name === 'staging');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued'`);
  // requested: a credential variable stored before the rule existed (legacy row) is caught when a run is requested
  const { seal } = await import('../src/crypto.js');
  const org0 = (await ownerPool.query('SELECT org_id FROM environments WHERE id = $1', [dev.id])).rows[0].org_id;
  await ownerPool.query('UPDATE environments SET variables_sealed = $2 WHERE id = $1', [dev.id, seal(org0, JSON.stringify({ legacy_key: { value: 'AKIAIOSFODNN7EXAMPLE', sensitive: true } }))]);
  const req = await P.u.c.post(`${P.base}/runs`, { environment: 'dev', kind: 'plan' });
  assert.equal(req.status, 400); assert.equal(req.body.error, 'static_credentials');
  await ownerPool.query('UPDATE environments SET variables_sealed = NULL WHERE id = $1', [dev.id]);

  // claimed: queued as managed, then the environment is switched to a self-hosted pool and the key is added.
  // The run is still claimed by Bunyaad's runners, so the checks still apply.
  const org = (await ownerPool.query('SELECT org_id FROM environments WHERE id = $1', [dev.id])).rows[0].org_id;
  const pool = (await ownerPool.query(`INSERT INTO agent_pools (org_id, name, token_hash) VALUES ($1, 'mine', $2) RETURNING id`, [org, 'h' + Date.now()])).rows[0].id;
  const rid = await P.run('dev', 'plan');
  await ownerPool.query('UPDATE environments SET agent_pool_id = $2 WHERE id = $1', [dev.id, pool]);
  assert.equal((await P.u.c.put(`${P.base}/environments/${dev.id}/variables/aws_secret_access_key`, { value: 'x', sensitive: true })).status, 200, 'self-hosted: your own keys are allowed');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued' AND id <> $1`, [rid]);
  assert.equal((await ownerPool.query(`SELECT * FROM claim_run('nokeys2', NULL)`)).rows[0].run_id, rid, 'claimed by the managed pool');
  const jr = await app.inject({ method: 'GET', url: '/api/runner/job', headers: { authorization: `Bearer ${await runnerToken(rid, 5)}` } });
  assert.notEqual(jr.statusCode, 200, 'no job handed to the managed runner');
  assert.equal((await P.get(rid)).run.status, 'failed');

  // self-hosted: a run of the self-hosted pool carries managed=false and no ambient-credential lockdown
  const rid2 = (await P.u.c.post(`${P.base}/runs`, { environment: 'dev', kind: 'plan' })).body.run?.id;
  assert.ok(rid2, 'self-hosted runs may use your own credentials');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued' AND id <> $1`, [rid2]);
  assert.equal((await ownerPool.query(`SELECT * FROM claim_run('agent', $1)`, [pool])).rows[0].run_id, rid2);
  const job = (await app.inject({ method: 'GET', url: '/api/runner/job', headers: { authorization: `Bearer ${await runnerToken(rid2, 5)}` } })).json().job;
  assert.equal(job.managed, false);
  void stg;
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status IN ('queued','running')`);
});

test('production: managed apply/destroy stays off until verified; plans and self-hosted runners still work', async () => {
  const { managedApplyAllowed } = await import('../src/runs.js');
  assert.equal(managedApplyAllowed({ NODE_ENV: 'production' }), false);
  assert.equal(managedApplyAllowed({ NODE_ENV: 'production', MANAGED_APPLY: 'yes' }), false, 'only the exact opt-in');
  assert.equal(managedApplyAllowed({ NODE_ENV: 'production', MANAGED_APPLY: 'enabled-after-verification' }), true);
  assert.equal(managedApplyAllowed({ NODE_ENV: 'development' }), true);
  const P = await teamProject('gate@example.com', 'gate');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued'`);
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    for (const kind of ['apply', 'destroy']) {
      const r = await P.u.c.post(`${P.base}/runs`, { environment: 'dev', kind });
      assert.equal(r.status, 403, kind); assert.equal(r.body.error, 'managed_apply_disabled');
    }
    const plan = await P.u.c.post(`${P.base}/runs`, { environment: 'dev', kind: 'plan' });
    assert.equal(plan.status, 200, 'plans still run');
  } finally { process.env.NODE_ENV = prev; }
  // an apply queued before the switch is refused when a runner claims it
  const rid = await P.run('dev', 'apply');
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status = 'queued' AND id <> $1`, [rid]);
  await ownerPool.query(`SELECT * FROM claim_run('gate', NULL)`);
  const { runnerToken } = await import('../src/keys.js');
  process.env.NODE_ENV = 'production';
  try {
    const jr = await app.inject({ method: 'GET', url: '/api/runner/job', headers: { authorization: `Bearer ${await runnerToken(rid, 5)}` } });
    assert.notEqual(jr.statusCode, 200);
  } finally { process.env.NODE_ENV = prev; }
  const run = (await P.get(rid)).run;
  assert.equal(run.status, 'failed'); assert.match(run.summary.error, /turned off/);
  await ownerPool.query(`UPDATE runs SET status = 'canceled' WHERE status IN ('queued','running')`);
});

test('job agent: the state backend uses the API address the job was given, not the public URL', async () => {
  const { stateAddressFor } = await import('../src/runner-task.js');
  const id = '09d1bdcd-04a1-4cf1-a901-363743e9d1e4';
  assert.equal(stateAddressFor(`http://localhost:8080/api/state/${id}`, 'http://api:8080'), `http://api:8080/api/state/${id}`);
  assert.equal(stateAddressFor(`https://app.example.com/api/state/${id}`, 'http://172.29.0.2:8080/'), `http://172.29.0.2:8080/api/state/${id}`);
  assert.throws(() => stateAddressFor('https://evil.example/elsewhere', 'http://api:8080'));
  assert.throws(() => stateAddressFor(`https://x/api/state/${id}?u=evil`, 'http://api:8080'));
});
