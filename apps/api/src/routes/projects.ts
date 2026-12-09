import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withOrg } from '../db.js';
import { newToken, seal, unseal } from '../crypto.js';
import { HttpError, requireOrg } from '../auth.js';
import { audit } from '../audit.js';
import { credentialVariable } from '../credential-guard.js';
import { has, LimitError, planOf } from '../plans.js';

const Cloud = z.enum(['aws', 'azure', 'gcp', 'oci', 'do']);
const Uuid = z.string().uuid();
const DEFAULT_REGION: Record<string, string> = { aws: 'us-east-1', azure: 'eastus', gcp: 'us-central1', oci: 'us-ashburn-1', do: 'nyc3' };
// Generated files: relative paths ending .tf/.tfvars/.hcl/.md/.json, no "..", bounded size.
const FilePath = z.string().max(200).regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]+\.(tf|tfvars|hcl|md|json|tftest\.hcl)$/);
const Files = z.record(FilePath, z.string().max(2_000_000)).refine(f => Object.keys(f).length <= 200, 'Too many files');

export function projectParam(req: any) { return Uuid.parse((req.params as any).projectId); }

export async function loadProject(tx: any, id: string) {
  const p = (await tx.query('SELECT * FROM projects WHERE id = $1 AND archived_at IS NULL', [id])).rows[0];
  if (!p) throw new HttpError(404, 'not_found', 'Project not found');
  return p;
}

function tokenProjectGuard(req: any, projectId: string) {
  const tp = req.principal?.tokenProject;
  if (tp && tp !== projectId) throw new HttpError(404, 'not_found', 'Project not found');
}

export default async function routes(app: FastifyInstance) {
  app.get('/api/orgs/:orgId/projects', async (req) => {
    const o = await requireOrg(req);
    return withOrg(o.id, async tx => ({ projects: (await tx.query(`
      SELECT p.id, p.name, p.cloud, p.region, p.git_repo, p.updated_at,
             v.version AS latest_version, v.cost_month
      FROM projects p LEFT JOIN LATERAL (SELECT version, cost_month FROM design_versions WHERE project_id = p.id ORDER BY version DESC LIMIT 1) v ON true
      WHERE p.archived_at IS NULL ORDER BY p.updated_at DESC`)).rows }));
  });

  app.post('/api/orgs/:orgId/projects', async (req) => {
    const o = await requireOrg(req, 'developer');
    const b = z.object({ name: z.string().trim().min(1).max(80), cloud: Cloud, region: z.string().max(40).optional() }).parse(req.body);
    return withOrg(o.id, async tx => {
      const plan = planOf((await tx.query('SELECT plan FROM orgs')).rows[0].plan);
      const n = Number((await tx.query('SELECT count(*) FROM projects WHERE archived_at IS NULL')).rows[0].count);
      if (plan.maxProjects !== null && n >= plan.maxProjects)
        throw new LimitError('project_limit', `The ${plan.name} plan allows ${plan.maxProjects} projects. Upgrade for unlimited projects.`);
      let p;
      try {
        p = (await tx.query(`INSERT INTO projects (org_id, name, cloud, region, created_by) VALUES (app_org(), $1, $2, $3, $4) RETURNING *`,
          [b.name, b.cloud, b.region ?? DEFAULT_REGION[b.cloud], req.principal!.userId])).rows[0];
      } catch (e: any) {
        if (e.code === '23505') throw new HttpError(409, 'name_taken', 'A project with this name already exists');
        throw e;
      }
      for (const [env, approval] of [['dev', false], ['staging', false], ['prod', true]] as const) {
        // OpenTofu client-side state encryption gets its own random passphrase per environment.
        const vars = { state_passphrase: { value: newToken(), sensitive: true } };
        await tx.query('INSERT INTO environments (org_id, project_id, name, requires_approval, variables_sealed) VALUES (app_org(), $1, $2, $3, $4)',
          [p.id, env, approval, seal(req.org!.id, JSON.stringify(vars))]);
      }
      await audit(tx, req, 'project.create', { type: 'project', id: p.id }, { name: b.name, cloud: b.cloud });
      return { project: p };
    });
  });

  app.get('/api/orgs/:orgId/projects/:projectId', async (req) => {
    const o = await requireOrg(req);
    const id = projectParam(req); tokenProjectGuard(req, id);
    return withOrg(o.id, async tx => {
      const project = await loadProject(tx, id);
      const latest = (await tx.query('SELECT id, version, graph, files, cost_month, message, author_id, created_at FROM design_versions WHERE project_id = $1 ORDER BY version DESC LIMIT 1', [id])).rows[0] ?? null;
      const environments = (await tx.query('SELECT id, name, requires_approval, cloud_auth, agent_pool_id, drift_hours, last_drift_at FROM environments WHERE project_id = $1 ORDER BY created_at', [id])).rows;
      return { project, latest, environments, role: o.role };
    });
  });

  app.patch('/api/orgs/:orgId/projects/:projectId', async (req) => {
    const o = await requireOrg(req, 'developer');
    const id = projectParam(req); tokenProjectGuard(req, id);
    const b = z.object({
      name: z.string().trim().min(1).max(80).optional(), region: z.string().max(40).optional(), cloud: Cloud.optional(),
      git_repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).nullable().optional(),
      git_branch: z.string().max(100).regex(/^[A-Za-z0-9._\/-]+$/).optional(),
      git_path: z.string().max(200).regex(/^[A-Za-z0-9._\/-]*$/).refine(s => !s.includes('..')).optional(),
    }).parse(req.body);
    return withOrg(o.id, async tx => {
      await loadProject(tx, id);
      const sets = Object.entries(b).filter(([, v]) => v !== undefined);
      if (sets.length) await tx.query(`UPDATE projects SET ${sets.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...sets.map(([, v]) => v)]);
      await audit(tx, req, 'project.update', { type: 'project', id }, b);
      return { project: await loadProject(tx, id) };
    });
  });

  app.delete('/api/orgs/:orgId/projects/:projectId', async (req) => {
    const o = await requireOrg(req, 'admin');
    const id = projectParam(req);
    return withOrg(o.id, async tx => {
      await loadProject(tx, id);
      await tx.query('UPDATE projects SET archived_at = now() WHERE id = $1', [id]);
      await audit(tx, req, 'project.archive', { type: 'project', id });
      return { ok: true };
    });
  });

  // ---- design versions: append-only, with a conflict check so two editors don't overwrite each other
  app.get('/api/orgs/:orgId/projects/:projectId/versions', async (req) => {
    const o = await requireOrg(req);
    const id = projectParam(req); tokenProjectGuard(req, id);
    return withOrg(o.id, async tx => ({ versions: (await tx.query(`
      SELECT v.id, v.version, v.message, v.cost_month, v.created_at, u.email AS author,
             jsonb_array_length(coalesce(v.graph->'nodes','[]'::jsonb)) AS resources
      FROM design_versions v LEFT JOIN users u ON u.id = v.author_id WHERE v.project_id = $1 ORDER BY v.version DESC LIMIT 200`, [id])).rows }));
  });

  app.get('/api/orgs/:orgId/projects/:projectId/versions/:version', async (req) => {
    const o = await requireOrg(req);
    const id = projectParam(req); tokenProjectGuard(req, id);
    const v = z.coerce.number().int().positive().parse((req.params as any).version);
    return withOrg(o.id, async tx => {
      const row = (await tx.query('SELECT * FROM design_versions WHERE project_id = $1 AND version = $2', [id, v])).rows[0];
      if (!row) throw new HttpError(404, 'not_found', 'Version not found');
      return { version: row };
    });
  });

  app.post('/api/orgs/:orgId/projects/:projectId/versions', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const o = await requireOrg(req, 'developer');
    const id = projectParam(req); tokenProjectGuard(req, id);
    const b = z.object({
      graph: z.object({ nodes: z.array(z.any()).max(5000) }).passthrough(),
      files: Files.default({}),
      message: z.string().max(500).default(''),
      cost_month: z.number().nonnegative().max(1e9).nullable().optional(),
      base_version: z.number().int().nonnegative(),  // the version the editor started from
    }).parse(req.body);
    return withOrg(o.id, async tx => {
      await tx.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [id]);
      await loadProject(tx, id);
      const latest = Number((await tx.query('SELECT coalesce(max(version),0) AS v FROM design_versions WHERE project_id = $1', [id])).rows[0].v);
      if (b.base_version !== latest)
        throw new HttpError(409, 'conflict', `Someone saved version ${latest} while you were editing. Reload to see their changes.`);
      const row = (await tx.query(`INSERT INTO design_versions (org_id, project_id, version, graph, files, cost_month, message, author_id)
        VALUES (app_org(), $1, $2, $3, $4, $5, $6, $7) RETURNING id, version, created_at`,
        [id, latest + 1, b.graph, b.files, b.cost_month ?? null, b.message, req.principal!.userId])).rows[0];
      await tx.query('UPDATE projects SET updated_at = now() WHERE id = $1', [id]);
      await audit(tx, req, 'design.save', { type: 'project', id }, { version: row.version });
      return { version: row };
    });
  });

  // ---- comments
  app.get('/api/orgs/:orgId/projects/:projectId/comments', async (req) => {
    const o = await requireOrg(req);
    const id = projectParam(req);
    return withOrg(o.id, async tx => ({ comments: (await tx.query(`SELECT c.id, c.node_ref, c.body, c.created_at, c.resolved_at, u.email AS author, u.name AS author_name
      FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE c.project_id = $1 ORDER BY c.created_at`, [id])).rows }));
  });

  app.post('/api/orgs/:orgId/projects/:projectId/comments', async (req) => {
    const o = await requireOrg(req, 'viewer');
    const id = projectParam(req);
    const b = z.object({ body: z.string().trim().min(1).max(5000), node_ref: z.string().max(200).optional() }).parse(req.body);
    return withOrg(o.id, async tx => {
      await loadProject(tx, id);
      const c = (await tx.query(`INSERT INTO comments (org_id, project_id, node_ref, body, author_id) VALUES (app_org(), $1, $2, $3, $4) RETURNING *`,
        [id, b.node_ref ?? null, b.body, req.principal!.userId])).rows[0];
      return { comment: c };
    });
  });

  app.patch('/api/orgs/:orgId/projects/:projectId/comments/:commentId', async (req) => {
    const o = await requireOrg(req, 'viewer');
    const cid = Uuid.parse((req.params as any).commentId);
    const { resolved } = z.object({ resolved: z.boolean() }).parse(req.body);
    return withOrg(o.id, async tx => {
      await tx.query(`UPDATE comments SET resolved_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1`, [cid, resolved]);
      return { ok: true };
    });
  });

  // ---- environments: approval rules, cloud identity (OIDC role), runner pool, drift schedule
  app.patch('/api/orgs/:orgId/projects/:projectId/environments/:envId', async (req) => {
    const o = await requireOrg(req, 'admin');
    const id = projectParam(req);
    const envId = Uuid.parse((req.params as any).envId);
    const b = z.object({
      requires_approval: z.boolean().optional(),
      cloud_auth: z.object({
        aws_role_arn: z.string().regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@\/-]+$/).optional(),
        azure_client_id: z.string().uuid().optional(), azure_tenant_id: z.string().uuid().optional(), azure_subscription_id: z.string().uuid().optional(),
        gcp_workload_provider: z.string().regex(/^projects\/\d+\/locations\/global\/workloadIdentityPools\/[\w-]+\/providers\/[\w-]+$/).optional(),
        gcp_service_account: z.string().email().optional(),
        // read-only identities used before approval (plan, drift, plan phase of apply/destroy)
        aws_plan_role_arn: z.string().regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@\/-]+$/).optional(),
        azure_plan_client_id: z.string().uuid().optional(),
        gcp_plan_service_account: z.string().email().optional(),
      }).strict().superRefine((a, ctx) => { for (const m of cloudAuthProblems(a)) ctx.addIssue({ code: 'custom', message: m }); }).optional(),
      agent_pool_id: Uuid.nullable().optional(),
      drift_hours: z.number().int().min(1).max(24 * 7).nullable().optional(),
    }).parse(req.body);
    return withOrg(o.id, async tx => {
      if (b.cloud_auth && Object.keys(b.cloud_auth).length) {
        const cloud = (await tx.query('SELECT cloud FROM projects WHERE id = $1', [id])).rows[0]?.cloud;
        const other = Object.keys(b.cloud_auth).filter(k => !k.startsWith(`${cloud}_`));
        if (other.length) throw new HttpError(400, 'bad_identity', `This is a ${cloud} project; remove ${other.join(', ')}`);
      }
      const plan = (await tx.query('SELECT plan FROM orgs')).rows[0].plan;
      if (b.drift_hours && !has(plan, 'drift')) throw new LimitError('feature', 'Drift detection needs the Business plan');
      if (b.agent_pool_id && !has(plan, 'agents')) throw new LimitError('feature', 'Self-hosted runners need the Business plan');
      if (b.requires_approval === false) {
        const e = (await tx.query('SELECT name FROM environments WHERE id = $1 AND project_id = $2', [envId, id])).rows[0];
        if (e?.name === 'prod') throw new HttpError(403, 'prod_protected', 'Production always needs an approved apply; this cannot be turned off');
      }
      const sets = Object.entries(b).filter(([, v]) => v !== undefined);
      if (sets.length) {
        const r = await tx.query(`UPDATE environments SET ${sets.map(([k], i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND project_id = $2 RETURNING *`,
          [envId, id, ...sets.map(([, v]) => v)]);
        if (!r.rowCount) throw new HttpError(404, 'not_found', 'Environment not found');
      }
      await audit(tx, req, 'environment.update', { type: 'environment', id: envId }, b);
      // Never send sealed variables or lock internals back to the browser.
      return { environment: (await tx.query(`SELECT id, name, requires_approval, cloud_auth, agent_pool_id, drift_hours, last_drift_at
        FROM environments WHERE id = $1`, [envId])).rows[0] };
    });
  });
}

export type Vars = Record<string, { value: string; sensitive: boolean }>;

/** A managed environment's identities must be complete pairs: a read-only plan identity and a separate apply
 *  identity, plus whatever that cloud needs to use them (Azure tenant and subscription, GCP provider). */
export function cloudAuthProblems(a: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  const pairs: [string, string, string][] = [['aws', 'aws_plan_role_arn', 'aws_role_arn'], ['azure', 'azure_plan_client_id', 'azure_client_id'], ['gcp', 'gcp_plan_service_account', 'gcp_service_account']];
  for (const [cloud, plan, write] of pairs) {
    if (a[plan] && !a[write]) out.push(`${cloud}: a plan identity needs an apply identity too (${write})`);
    if (a[write] && !a[plan]) out.push(`${cloud}: add a read-only plan identity (${plan}); plans never use the apply identity`);
    if (a[plan] && a[plan] === a[write]) out.push(`${cloud}: the plan identity must be a different, read-only identity`);
  }
  if ((a.azure_client_id || a.azure_plan_client_id) && !(a.azure_tenant_id && a.azure_subscription_id)) out.push('azure: tenant ID and subscription ID are required');
  if ((a.azure_tenant_id || a.azure_subscription_id) && !(a.azure_client_id || a.azure_plan_client_id)) out.push('azure: tenant and subscription need client IDs');
  if ((a.gcp_service_account || a.gcp_plan_service_account) && !a.gcp_workload_provider) out.push('gcp: the workload identity provider is required');
  if (a.gcp_workload_provider && !(a.gcp_service_account || a.gcp_plan_service_account)) out.push('gcp: the workload identity provider needs service accounts');
  for (const k of ['gcp_service_account', 'gcp_plan_service_account'])
    if (a[k] && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(a[k]!)) out.push(`gcp: ${k} must be a service account email (name@project.iam.gserviceaccount.com)`);
  return out;
}
export function readVars(orgId: string, sealed: Buffer | null): Vars {
  return sealed ? JSON.parse(unseal(orgId, sealed).toString()) : {};
}

export async function variableRoutes(app: FastifyInstance) {
  const VarName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
  // Sensitive values are never sent back; only their names.
  app.get('/api/orgs/:orgId/projects/:projectId/environments/:envId/variables', async (req) => {
    const o = await requireOrg(req, 'developer');
    const envId = Uuid.parse((req.params as any).envId);
    return withOrg(o.id, async tx => {
      const e = (await tx.query('SELECT variables_sealed FROM environments WHERE id = $1 AND project_id = $2', [envId, projectParam(req)])).rows[0];
      if (!e) throw new HttpError(404, 'not_found', 'Environment not found');
      const v = readVars(o.id, e.variables_sealed);
      return { variables: Object.entries(v).map(([name, x]) => ({ name, sensitive: x.sensitive, value: x.sensitive ? null : x.value })) };
    });
  });
  app.put('/api/orgs/:orgId/projects/:projectId/environments/:envId/variables/:name', async (req) => {
    const o = await requireOrg(req, 'admin');
    const envId = Uuid.parse((req.params as any).envId), name = VarName.parse((req.params as any).name);
    const b = z.object({ value: z.string().max(32768), sensitive: z.boolean().default(false) }).parse(req.body);
    return withOrg(o.id, async tx => {
      const e = (await tx.query('SELECT variables_sealed, agent_pool_id FROM environments WHERE id = $1 AND project_id = $2 FOR UPDATE', [envId, projectParam(req)])).rows[0];
      if (!e) throw new HttpError(404, 'not_found', 'Environment not found');
      // Managed runs reach the cloud only through Bunyaad's phase-bound identity. A key stored here would let
      // code use it during plan, before anyone approved anything. (Self-hosted runners use your own credentials.)
      const cred = e.agent_pool_id ? null : credentialVariable(name, b.value);
      if (cred) throw new HttpError(400, 'static_credentials', `${cred}. Managed runs use Bunyaad's short-lived cloud identity (Deploy settings), never stored keys. To use your own credentials, use a self-hosted runner.`);
      const v = readVars(o.id, e.variables_sealed);
      v[name] = { value: b.value, sensitive: b.sensitive };
      await tx.query('UPDATE environments SET variables_sealed = $2 WHERE id = $1', [envId, seal(o.id, JSON.stringify(v))]);
      await audit(tx, req, 'variable.set', { type: 'environment', id: envId }, { name, sensitive: b.sensitive });
      return { ok: true };
    });
  });
  app.delete('/api/orgs/:orgId/projects/:projectId/environments/:envId/variables/:name', async (req) => {
    const o = await requireOrg(req, 'admin');
    const envId = Uuid.parse((req.params as any).envId), name = VarName.parse((req.params as any).name);
    return withOrg(o.id, async tx => {
      const e = (await tx.query('SELECT variables_sealed FROM environments WHERE id = $1 AND project_id = $2 FOR UPDATE', [envId, projectParam(req)])).rows[0];
      if (!e) throw new HttpError(404, 'not_found', 'Environment not found');
      const v = readVars(o.id, e.variables_sealed);
      delete v[name];
      await tx.query('UPDATE environments SET variables_sealed = $2 WHERE id = $1', [envId, seal(o.id, JSON.stringify(v))]);
      await audit(tx, req, 'variable.delete', { type: 'environment', id: envId }, { name });
      return { ok: true };
    });
  });
}
