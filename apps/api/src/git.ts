import { importPKCS8, SignJWT } from 'jose';
import { config } from './config.js';
import { HttpError } from './auth.js';
import { unseal } from './crypto.js';

export interface Conn { provider: string; account: string; installation_id: string | null; token_sealed: Buffer | null }
export interface PrInput {
  repo: string; base: string; branch: string; dir: string;
  files: Record<string, string>; title: string; body: string;
}

let fetchImpl: typeof fetch = (...a) => fetch(...a);
export function setFetch(f: typeof fetch) { fetchImpl = f; }   // tests

async function call(url: string, token: string, init: RequestInit = {}, scheme = 'Bearer') {
  const r = await fetchImpl(url, {
    ...init,
    headers: { authorization: `${scheme} ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json',
      'user-agent': 'bunyaad', 'x-github-api-version': '2022-11-28', ...(init.headers ?? {}) },
  });
  const text = await r.text();
  const body = text ? JSON.parse(text) : {};
  if (!r.ok) {
    const e: any = new HttpError(r.status === 404 ? 404 : 502, 'git_error', `Git provider said ${r.status}: ${body.message ?? text.slice(0, 200)}`);
    e.providerStatus = r.status;
    throw e;
  }
  return body;
}

// ---------------------------------------------------------------- GitHub
async function appJwt() {
  if (!config.github.appId || !config.github.appPrivateKey) throw new HttpError(400, 'not_configured', 'GitHub App is not configured');
  const key = await importPKCS8(config.github.appPrivateKey.replace(/\\n/g, '\n'), 'RS256');
  return new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setIssuer(config.github.appId)
    .setIssuedAt(Math.floor(Date.now() / 1000) - 60).setExpirationTime('9m').sign(key);
}

async function githubToken(orgId: string, c: Conn): Promise<string> {
  if (c.installation_id) {
    const r = await call(`${config.github.apiUrl}/app/installations/${c.installation_id}/access_tokens`, await appJwt(), { method: 'POST' });
    return r.token;
  }
  if (c.token_sealed) return unseal(orgId, c.token_sealed).toString();
  throw new HttpError(400, 'not_connected', 'GitHub is not connected');
}

export async function githubRepos(orgId: string, c: Conn) {
  const token = await githubToken(orgId, c);
  const api = config.github.apiUrl;
  const r = c.installation_id ? (await call(`${api}/installation/repositories?per_page=100`, token)).repositories
    : await call(`${api}/user/repos?per_page=100&sort=updated`, token);
  return (r as any[]).map(x => ({ full_name: x.full_name, default_branch: x.default_branch, private: x.private }));
}

// Import limits: enough for real infra repos, small enough to keep one request fast and cheap.
export const IMPORT_LIMITS = { files: 300, fileBytes: 512 * 1024, totalBytes: 4 * 1024 * 1024 };
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Read every Terraform/OpenTofu file (*.tf) under one folder of a GitHub repository. */
export async function githubTfFiles(orgId: string, c: Conn, x: { repo: string; ref?: string; path?: string }) {
  if (!REPO_RE.test(x.repo)) throw new HttpError(400, 'bad_repo', 'Repository must look like owner/name');
  const token = await githubToken(orgId, c);
  const api = `${config.github.apiUrl}/repos/${x.repo}`;
  const ref = x.ref || (await call(api, token)).default_branch;
  const dir = (x.path ?? '').replace(/^\/+|\/+$/g, '');
  const tree = await call(`${api}/git/trees/${encodeURIComponent(ref)}?recursive=1`, token);
  const tf = (tree.tree as any[]).filter(t => t.type === 'blob' && t.path.endsWith('.tf')
    && (!dir || t.path === dir || t.path.startsWith(dir + '/')) && !t.path.split('/').includes('.terraform'));
  const skipped: { path: string; reason: string }[] = [];
  const pick: any[] = [];
  let total = 0;
  for (const t of tf) {
    if (pick.length >= IMPORT_LIMITS.files) { skipped.push({ path: t.path, reason: 'file limit reached' }); continue; }
    if ((t.size ?? 0) > IMPORT_LIMITS.fileBytes) { skipped.push({ path: t.path, reason: 'file too large' }); continue; }
    if (total + (t.size ?? 0) > IMPORT_LIMITS.totalBytes) { skipped.push({ path: t.path, reason: 'import size limit reached' }); continue; }
    total += t.size ?? 0; pick.push(t);
  }
  const files: { path: string; content: string }[] = [];
  for (let i = 0; i < pick.length; i += 8) {
    const batch = await Promise.all(pick.slice(i, i + 8).map(async t => {
      const b = await call(`${api}/git/blobs/${t.sha}`, token);
      return { path: t.path as string, content: Buffer.from(b.content ?? '', b.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8') };
    }));
    files.push(...batch);
  }
  return { repo: x.repo, ref, path: dir, files, skipped, truncated: Boolean(tree.truncated) };
}

async function githubPr(orgId: string, c: Conn, p: PrInput) {
  const token = await githubToken(orgId, c);
  const api = `${config.github.apiUrl}/repos/${p.repo}`;
  const base = await call(`${api}/git/ref/heads/${encodeURIComponent(p.base)}`, token);
  const baseSha = base.object.sha;
  const baseCommit = await call(`${api}/git/commits/${baseSha}`, token);
  const tree = await call(`${api}/git/trees`, token, { method: 'POST', body: JSON.stringify({
    base_tree: baseCommit.tree.sha,
    tree: Object.entries(p.files).map(([path, content]) => ({ path: joinPath(p.dir, path), mode: '100644', type: 'blob', content })),
  }) });
  const commit = await call(`${api}/git/commits`, token, { method: 'POST', body: JSON.stringify({
    message: p.title, tree: tree.sha, parents: [baseSha] }) });
  let branch = p.branch;
  for (let i = 0; ; i++) {
    try { await call(`${api}/git/refs`, token, { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }) }); break; }
    catch (e: any) { if (e.providerStatus !== 422 || i > 3) throw e; branch = `${p.branch}-${i + 2}`; }
  }
  const pr = await call(`${api}/pulls`, token, { method: 'POST', body: JSON.stringify({ title: p.title, head: branch, base: p.base, body: p.body }) });
  return { url: pr.html_url as string, number: pr.number as number, branch };
}

// ---------------------------------------------------------------- GitLab (token-based)
const GITLAB = process.env.GITLAB_URL ?? 'https://gitlab.com';
async function gitlabPr(orgId: string, c: Conn, p: PrInput) {
  if (!c.token_sealed) throw new HttpError(400, 'not_connected', 'GitLab is not connected');
  const token = unseal(orgId, c.token_sealed).toString();
  const api = `${GITLAB}/api/v4/projects/${encodeURIComponent(p.repo)}`;
  const tree = await call(`${api}/repository/tree?ref=${encodeURIComponent(p.base)}&path=${encodeURIComponent(p.dir)}&per_page=100`, token, {}, 'Bearer').catch(() => []);
  const existing = new Set((tree as any[]).map(t => t.path));
  await call(`${api}/repository/commits`, token, { method: 'POST', body: JSON.stringify({
    branch: p.branch, start_branch: p.base, commit_message: p.title,
    actions: Object.entries(p.files).map(([path, content]) => {
      const full = joinPath(p.dir, path);
      return { action: existing.has(full) ? 'update' : 'create', file_path: full, content };
    }),
  }) });
  const mr = await call(`${api}/merge_requests`, token, { method: 'POST', body: JSON.stringify({
    source_branch: p.branch, target_branch: p.base, title: p.title, description: p.body, remove_source_branch: true }) });
  return { url: mr.web_url as string, number: mr.iid as number, branch: p.branch };
}

export async function validateToken(provider: string, token: string): Promise<string> {
  if (provider === 'github') return (await call(`${config.github.apiUrl}/user`, token)).login;
  if (provider === 'gitlab') return (await call(`${GITLAB}/api/v4/user`, token)).username;
  throw new HttpError(400, 'unsupported', `${provider} is not supported yet`);
}

export async function openPullRequest(orgId: string, c: Conn, p: PrInput) {
  if (c.provider === 'github') return githubPr(orgId, c, p);
  if (c.provider === 'gitlab') return gitlabPr(orgId, c, p);
  throw new HttpError(400, 'unsupported', `${c.provider} pull requests are not supported yet`);
}

function joinPath(dir: string, f: string) { return [dir.replace(/^\/+|\/+$/g, ''), f].filter(Boolean).join('/'); }

/** Pull request description: what changed, what it costs, what the checks found. */
export function prBody(x: { project: string; version: number; resources: number; cost?: number | null; costBefore?: number | null;
  checks?: { high: number; medium: number; low: number }; url: string }) {
  const money = (v: number) => `$${v.toFixed(2)}`;
  const delta = x.cost != null && x.costBefore != null ? x.cost - x.costBefore : null;
  const lines = [
    `### Bunyaad · ${x.project} · version ${x.version}`, '',
    '| | |', '|---|---|',
    `| Resources | ${x.resources} |`,
    x.cost != null ? `| Estimated cost | ${money(x.cost)} / month${delta != null ? ` (${delta >= 0 ? '+' : '−'}${money(Math.abs(delta))})` : ''} |` : '',
    x.checks ? `| Checks | ${x.checks.high} high · ${x.checks.medium} medium · ${x.checks.low} low |` : '',
    '', x.checks && x.checks.high > 0 ? '> **Review first:** this change has high-severity findings.' : '',
    `[Open the design in Bunyaad](${x.url})`, '',
    '<sub>Generated by Bunyaad. Prices are on-demand list prices from each cloud\'s official price list.</sub>',
  ];
  return lines.filter(l => l !== '').join('\n');
}
