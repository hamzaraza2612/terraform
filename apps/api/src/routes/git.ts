import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { withOrg } from '../db.js';
import { seal } from '../crypto.js';
import { HttpError, requireOrg, requireUser } from '../auth.js';
import { audit, count } from '../audit.js';
import { githubRepos, githubTfFiles, openPullRequest, prBody, validateToken } from '../git.js';
import { has, LimitError } from '../plans.js';
import { loadProject, projectParam } from './projects.js';

const Provider = z.enum(['github', 'gitlab']);

// The GitHub App install round-trip carries the org id in a signed "state" so nobody can attach
// an installation to an org they don't administer.
function signState(orgId: string, userId: string) {
  const exp = Date.now() + 15 * 60e3;
  const payload = `${orgId}.${userId}.${exp}`;
  return `${payload}.${createHmac('sha256', Buffer.from(config.masterKey, 'base64')).update(payload).digest('base64url')}`;
}
function readState(s: string) {
  const [orgId, userId, exp, mac] = s.split('.');
  const want = createHmac('sha256', Buffer.from(config.masterKey, 'base64')).update(`${orgId}.${userId}.${exp}`).digest('base64url');
  if (!mac || mac.length !== want.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(want)) || Number(exp) < Date.now()) return null;
  return { orgId, userId };
}

export default async function routes(app: FastifyInstance) {
  app.get('/api/orgs/:orgId/git', async (req) => {
    const o = await requireOrg(req);
    return withOrg(o.id, async tx => ({
      connections: (await tx.query('SELECT id, provider, account, installation_id IS NOT NULL AS app, created_at FROM git_connections')).rows,
      github_app: Boolean(config.github.appId && config.github.appSlug),
    }));
  });

  // Connect with a personal or project access token (GitHub fine-grained token, GitLab project token).
  app.post('/api/orgs/:orgId/git/token', async (req) => {
    const o = await requireOrg(req, 'admin');
    const b = z.object({ provider: Provider, token: z.string().min(10).max(500) }).parse(req.body);
    const account = await validateToken(b.provider, b.token);
    return withOrg(o.id, async tx => {
      await tx.query(`INSERT INTO git_connections (org_id, provider, account, token_sealed) VALUES (app_org(), $1, $2, $3)
        ON CONFLICT (org_id, provider) DO UPDATE SET account = EXCLUDED.account, token_sealed = EXCLUDED.token_sealed, installation_id = NULL`,
        [b.provider, account, seal(o.id, b.token)]);
      await audit(tx, req, 'git.connect', { type: 'git', id: b.provider }, { account, method: 'token' });
      return { provider: b.provider, account };
    });
  });

  app.get('/api/orgs/:orgId/git/github/install', async (req, reply) => {
    const o = await requireOrg(req, 'admin');
    if (!config.github.appSlug) throw new HttpError(404, 'disabled', 'GitHub App is not configured');
    return reply.redirect(`https://github.com/apps/${config.github.appSlug}/installations/new?state=${encodeURIComponent(signState(o.id, req.principal!.userId))}`);
  });

  // GitHub redirects here after the app is installed ("Setup URL" in the GitHub App settings).
  app.get('/api/git/github/setup', async (req, reply) => {
    const p = await requireUser(req);
    const { installation_id, state } = z.object({ installation_id: z.coerce.number().int().positive(), state: z.string() }).parse(req.query);
    const st = readState(state);
    if (!st || st.userId !== p.userId) return reply.redirect('/?git=failed');
    (req.params as any).orgId = st.orgId;
    const o = await requireOrg(req, 'admin');
    await withOrg(o.id, async tx => {
      await tx.query(`INSERT INTO git_connections (org_id, provider, account, installation_id) VALUES (app_org(), 'github', $1, $2)
        ON CONFLICT (org_id, provider) DO UPDATE SET installation_id = EXCLUDED.installation_id, token_sealed = NULL, account = EXCLUDED.account`,
        [`installation ${installation_id}`, installation_id]);
      await audit(tx, req, 'git.connect', { type: 'git', id: 'github' }, { method: 'app', installation_id });
    });
    return reply.redirect('/?git=connected');
  });

  app.delete('/api/orgs/:orgId/git/:provider', async (req) => {
    const o = await requireOrg(req, 'admin');
    const provider = Provider.parse((req.params as any).provider);
    return withOrg(o.id, async tx => {
      await tx.query('DELETE FROM git_connections WHERE provider = $1', [provider]);
      await audit(tx, req, 'git.disconnect', { type: 'git', id: provider });
      return { ok: true };
    });
  });

  app.get('/api/orgs/:orgId/git/github/repos', async (req) => {
    const o = await requireOrg(req, 'developer');
    const c = await withOrg(o.id, async tx => (await tx.query(`SELECT * FROM git_connections WHERE provider = 'github'`)).rows[0]);
    if (!c) throw new HttpError(400, 'not_connected', 'Connect GitHub first');
    return { repos: await githubRepos(o.id, c) };
  });

  // Read the Terraform/OpenTofu files of a repository so the studio can draw them as a diagram.
  // Read-only: nothing is written to the repository and no cloud is touched.
  app.post('/api/orgs/:orgId/git/github/import', async (req) => {
    const o = await requireOrg(req, 'developer');
    const b = z.object({ repo: z.string().min(3).max(200), ref: z.string().max(200).optional(), path: z.string().max(500).optional() }).parse(req.body);
    const c = await withOrg(o.id, async tx => (await tx.query(`SELECT * FROM git_connections WHERE provider = 'github'`)).rows[0]);
    if (!c) throw new HttpError(400, 'not_connected', 'Connect GitHub first');
    const r = await githubTfFiles(o.id, c, b);
    await withOrg(o.id, tx => audit(tx, req, 'git.import', { type: 'git', id: b.repo }, { ref: r.ref, path: r.path, files: r.files.length }));
    return r;
  });

  // Open a pull request with the generated code of one saved version.
  app.post('/api/orgs/:orgId/projects/:projectId/pull-requests', async (req) => {
    const o = await requireOrg(req, 'developer');
    const id = projectParam(req);
    const b = z.object({
      version: z.number().int().positive().optional(),
      title: z.string().max(200).optional(),
      checks: z.object({ high: z.number().int().min(0), medium: z.number().int().min(0), low: z.number().int().min(0) }).optional(),
    }).parse(req.body);
    const ctx = await withOrg(o.id, async tx => {
      const plan = (await tx.query('SELECT plan FROM orgs')).rows[0].plan;
      if (!has(plan, 'git_pr')) throw new LimitError('feature', 'Pull requests are not in your plan');
      const project = await loadProject(tx, id);
      if (!project.git_repo) throw new HttpError(400, 'no_repo', 'Choose a repository for this project first');
      const v = (await tx.query(`SELECT * FROM design_versions WHERE project_id = $1 ${b.version ? 'AND version = $2' : ''} ORDER BY version DESC LIMIT 1`,
        b.version ? [id, b.version] : [id])).rows[0];
      if (!v) throw new HttpError(400, 'no_version', 'Save the design before opening a pull request');
      if (!Object.keys(v.files).length) throw new HttpError(400, 'no_files', 'This version has no generated code');
      const prev = (await tx.query('SELECT cost_month FROM design_versions WHERE project_id = $1 AND version < $2 ORDER BY version DESC LIMIT 1', [id, v.version])).rows[0];
      const providerPref = project.git_repo.includes('gitlab:') ? 'gitlab' : null;
      const conn = (await tx.query(`SELECT * FROM git_connections ORDER BY (provider = coalesce($1, 'github')) DESC LIMIT 1`, [providerPref])).rows[0];
      if (!conn) throw new HttpError(400, 'not_connected', 'Connect GitHub or GitLab first');
      return { project, v, prev, conn };
    });
    const { project, v, prev, conn } = ctx;
    const result = await openPullRequest(o.id, conn, {
      repo: project.git_repo.replace(/^gitlab:/, ''), base: project.git_branch, dir: project.git_path,
      branch: `bunyaad/${project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-v${v.version}`,
      files: v.files, title: b.title ?? `Bunyaad: ${project.name} version ${v.version}${v.message ? ` · ${v.message}` : ''}`,
      body: prBody({ project: project.name, version: v.version, resources: (v.graph.nodes ?? []).length,
        cost: v.cost_month != null ? Number(v.cost_month) : null, costBefore: prev?.cost_month != null ? Number(prev.cost_month) : null,
        checks: b.checks, url: `${config.publicUrl}/?project=${project.id}&org=${o.id}` }),
    });
    await withOrg(o.id, async tx => {
      await audit(tx, req, 'git.pull_request', { type: 'project', id }, { url: result.url, version: v.version });
      await count(tx, 'pull_requests');
    });
    return result;
  });
}
