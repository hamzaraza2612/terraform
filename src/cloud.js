// ---------- Bunyaad cloud layer: accounts, saved projects, Git, runs, team, billing ----------
// Turns on only when the page is served by the Bunyaad API (GET /api/me answers JSON).
// Opened from a file or a plain static server, the studio keeps working as an offline demo.
var CPAGES = {};
const CLOUD = { on: false, me: null, org: null, info: null, project: null, version: 0, saved: '', envs: [], runs: [], run: null, logs: [],
  poll: null, billing: null, plans: null, team: null, tokens: null, audit: null, git: null, repos: null, newToken: null, newAgent: null, busy: false, cfg: null };

async function api(method, path, body) {
  const r = await fetch(path, { method, credentials: 'same-origin', headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined });
  const j = (r.headers.get('content-type') || '').includes('json') ? await r.json() : null;
  if (!r.ok) { const e = new Error(j?.message || `Request failed (${r.status})`); e.status = r.status; e.code = j?.error; throw e; }
  return j;
}
const orgUrl = p => `/api/orgs/${CLOUD.org.id}${p}`;
const projUrl = p => orgUrl(`/projects/${CLOUD.project.id}${p}`);
const when = d => d ? new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '·';
const isDirty = () => CLOUD.project && snapObj() !== CLOUD.saved;
async function act(fn, ok) { try { CLOUD.busy = true; const r = await fn(); if (ok) toast(ok); return r; } catch (e) { toast(e.message); if (e.status === 401) showAuth(); } finally { CLOUD.busy = false; } }

// ---------- boot
async function cloudBoot() {
  let me;
  try {
    const r = await fetch('/api/me', { credentials: 'same-origin' });
    if (!(r.headers.get('content-type') || '').includes('json')) return;          // static hosting: demo mode
    CLOUD.on = true;
    if (r.status === 401) { showAuth(); return; }
    me = await r.json();
  } catch { return; }
  await cloudStart(me);
}

// Project settings a new SaaS project starts with: no invented owner, cost center or budget.
const PROJ_BLANK = { owner: '', cc: '', budget: 0, maxcost: 0, rightsize: true, block: true, approvals: 1, geo: 'any' };

async function cloudStart(me) {
  CLOUD.on = true; CLOUD.me = me;
  hideAuth();
  // the cloud app shows only real data: drop the demo's sample history, scans and modules
  S.prs = []; S.activity = []; S.scan = null; S.modules = []; S.nodes = []; S.proj.name = '';
  Object.assign(S.proj, PROJ_BLANK); for (const k in S.integ) S.integ[k] = false; S.env = 'dev';
  const q = new URLSearchParams(location.search);
  if (q.get('invite')) { const r = await act(() => api('POST', '/api/invites/accept', { token: q.get('invite') }), 'Invitation accepted'); if (r) { CLOUD.me = r; CLOUD.org = r.orgs.find(o => o.id === r.org_id); } }
  CLOUD.org = CLOUD.org || CLOUD.me.orgs.find(o => o.id === (q.get('org') || localStorage.getItem('bny_org'))) || CLOUD.me.orgs[0];
  if (q.get('git') === 'connected') toast('GitHub connected');
  const route = parseRoute(INIT_HASH);
  history.replaceState(null, '', location.pathname + location.hash);
  await loadOrg();
  const pid = q.get('project') || route?.project || (route ? null : sessionStorage.getItem('bny_project'));
  if (pid && await openProject(pid, true, route?.page)) return;
  S.page = route && !route.project && GPAGES.includes(route.page) ? route.page : 'projects'; render();
}

async function loadOrg() {
  if (!CLOUD.org) return;
  try { localStorage.setItem('bny_org', CLOUD.org.id); } catch {}
  CLOUD.info = await api('GET', orgUrl(''));
  CLOUD.projects = (await api('GET', orgUrl('/projects'))).projects;
  CLOUD.team = CLOUD.tokens = CLOUD.audit = CLOUD.git = CLOUD.billing = CLOUD.repos = null;
}

// ---------- sign in
function showAuth(msg) {
  let el = $('auth');
  if (!el) { el = document.createElement('div'); el.id = 'auth'; el.className = 'cl-auth'; document.body.appendChild(el); }
  const q = new URLSearchParams(location.search).get('auth');
  const note = msg || (q === 'expired' ? 'That sign-in link has expired. Ask for a new one.' : q === 'failed' ? 'Sign-in did not finish. Try again.' : '');
  el.innerHTML = `<form class="cl-box" id="authf" novalidate>
    <div class="logo" style="padding:0 0 6px">${$('nav').querySelector('.logo')?.innerHTML || 'Bunyaad'}</div>
    <h1 id="authh">Sign in to Bunyaad</h1>
    <p class="muted" style="margin:0 0 14px">Draw cloud infrastructure, get reviewed Terraform/OpenTofu, see the real price.</p>
    ${note ? `<p class="cl-note">${esc(note)}</p>` : ''}
    <div class="field"><label for="a-email">Work email</label><input class="inp" id="a-email" type="email" autocomplete="email" required></div>
    <div class="field" id="a-namef" hidden><label for="a-name">Your name</label><input class="inp" id="a-name" autocomplete="name"></div>
    <div class="field"><label for="a-pw">Password</label><input class="inp" id="a-pw" type="password" autocomplete="current-password" minlength="10"></div>
    <button class="btn pri" style="width:100%" id="a-go">Sign in</button>
    <div class="cl-row"><button type="button" class="btn ghost sm" data-cl="auth-mode">Create an account</button><button type="button" class="btn ghost sm" data-cl="auth-magic">Email me a sign-in link</button></div>
    <a class="btn" style="width:100%;margin-top:8px;text-decoration:none;color:inherit" href="/api/auth/github" id="a-gh" hidden>Continue with GitHub</a>
    <p class="muted" style="font-size:12px;margin:14px 0 0">Free plan: 2 users, 3 projects, all 5 clouds. No card needed.</p>
    <p class="muted" style="font-size:12px;margin:6px 0 0">By continuing you accept the <a href="/legal/terms" target="_blank" rel="noopener">Terms</a> and <a href="/legal/privacy" target="_blank" rel="noopener">Privacy Policy</a>.</p>
  </form>`;
  el.hidden = false;
  fetch('/api/auth/providers').then(r => r.json()).then(p => { if (p.github && $('a-gh')) $('a-gh').hidden = false; }).catch(() => {});
  $('authf').onsubmit = async e => {
    e.preventDefault();
    const signup = el.dataset.mode === 'signup';
    const body = { email: $('a-email').value, password: $('a-pw').value, ...(signup ? { name: $('a-name').value } : {}) };
    const me = await act(() => api('POST', signup ? '/api/auth/signup' : '/api/auth/login', body));
    if (me) cloudStart(me);
  };
  setTimeout(() => $('a-email')?.focus(), 30);
}
function hideAuth() { const el = $('auth'); if (el) el.hidden = true; }

// ---------- projects
async function openProject(id, quiet, page) {
  try {
    const r = await api('GET', orgUrl(`/projects/${id}`));
    CLOUD.project = r.project; CLOUD.envs = r.environments; CLOUD.runs = []; CLOUD.run = null; CLOUD.vars = null; CLOUD.runsLoaded = false; CLOUD.prUrl = null; CLOUD.versions = null; CLOUD.audit = null;
    const g = r.latest?.graph;
    Object.assign(S.proj, PROJ_BLANK); S.env = 'dev';
    if (g && g.nodes) { S.cloud = g.cloud || r.project.cloud; S.nodes = g.nodes; S.seq = Math.max(1, g.seq || 1); if (g.region) S.region[S.cloud] = g.region; if (g.proj) Object.assign(S.proj, g.proj); }
    else { S.cloud = r.project.cloud; S.nodes = []; S.region[S.cloud] = r.project.region; }
    S.proj.name = r.project.name; S.sel = null; S.hist = [];
    CLOUD.version = r.latest?.version || 0;
    CLOUD.saved = snapObj(); S.deployed = CLOUD.saved;
    try { sessionStorage.setItem('bny_project', id); } catch {}
    S.page = page || (S.nodes.length ? 'overview' : 'design'); render();
    return true;
  } catch (e) { if (!quiet) toast(e.message); return false; }
}

async function saveProject(message) {
  if (!CLOUD.project) return toast('Open or create a project first');
  const graph = { nodes: S.nodes, cloud: S.cloud, seq: S.seq, region: S.region[S.cloud], proj: Object.fromEntries(Object.keys(PROJ_BLANK).map(k => [k, S.proj[k]])) };
  const r = await act(() => api('POST', projUrl('/versions'), { graph, files: files(), cost_month: Math.round(total('prod') * 100) / 100,
    message: message || '', base_version: CLOUD.version }));
  if (r) { CLOUD.version = r.version.version; CLOUD.saved = snapObj(); CLOUD.versions = null; toast(`Saved as version ${CLOUD.version}`); render(); }
  return r;
}

CPAGES.projects = function () {
  const P = CLOUD.projects || [], lim = CLOUD.info?.plan?.maxProjects, full = lim !== null && lim !== undefined && P.length >= lim;
  const q = (CLOUD.pq || '').toLowerCase(), L = P.filter(p => !q || p.name.toLowerCase().includes(q) || (p.git_repo || '').toLowerCase().includes(q));
  $('main').innerHTML = `<div class="page">${pageHead('Projects', `${esc(CLOUD.org.name)} · ${esc(CLOUD.info?.plan?.name || '')} plan${lim ? ` · ${P.length} of ${lim} projects` : ''}`,
    `${P.length > 3 ? `<input class="inp" id="pq" placeholder="Find a project" aria-label="Find a project" value="${esc(CLOUD.pq || '')}" style="width:220px">` : ''}<button class="btn pri" data-cl="new-project"${full ? ' disabled title="Upgrade for more projects"' : ''}>New project</button>`)}
  ${P.length ? `<div class="pgrid">${L.map(p => `<button class="card pcard" data-cl="open" data-id="${p.id}">
     <div class="pc-top"><i class="cdot" style="--cd:${CL[p.cloud]?.dot}"></i><span>${esc(CL[p.cloud]?.label || p.cloud)}</span><span class="grow"></span><small>${esc(p.region)}</small></div>
     <b class="pc-name">${esc(p.name)}</b>
     <div class="pc-stats"><div><small>Version</small><b>${p.latest_version || '·'}</b></div><div><small>Per month</small><b>${p.cost_month != null ? money(+p.cost_month) : '·'}</b></div><div><small>Updated</small><b>${when(p.updated_at)}</b></div></div>
     <div class="pc-foot">${p.git_repo ? `<span class="mono">${esc(p.git_repo)}</span>` : '<span class="muted">No repository</span>'}</div></button>`).join('')}
     ${full ? '' : '<button class="card pcard pnew" data-cl="new-project"><b>+ New project</b><small>Blank, from a blueprint, or import Terraform</small></button>'}</div>`
  : `<div class="card hero"><h2>Create your first project</h2><p class="muted">A project is one set of infrastructure: one cloud, three environments (dev, staging, prod), one Git folder.</p>
     <div class="hero-opts"><button class="card" data-cl="new-project"><b>Start blank</b><small>Pick a cloud and add services one by one</small></button><button class="card" data-cl="new-project" data-tpl="1"><b>From a blueprint</b><small>Web app, static site, Kubernetes and more</small></button><button class="card" data-cl="new-project" data-imp="1"><b>Import Terraform</b><small>Paste existing .tf code to draw it</small></button></div></div>`}
  </div>`;
  const pq = $('pq'); if (pq) pq.oninput = () => { CLOUD.pq = pq.value; const pos = pq.selectionStart; render(); const n = $('pq'); n.focus(); n.setSelectionRange(pos, pos); };
};

function newProjectDialog(opt = {}) {
  CLOUD.npCloud = CLOUD.npCloud || 'aws';
  openDlg('New project', `<form id="npf" class="np mb"><div class="field"><label for="np-name">Project name</label><input class="inp" id="np-name" required maxlength="80" placeholder="web-shop" autocomplete="off"></div>
   <div class="field"><span class="lbl">Cloud</span><div class="np-clouds" role="radiogroup" aria-label="Cloud">${Object.entries(CL).map(([k, v]) => `<label class="np-c"><input type="radio" name="np-cloud" value="${k}"${k === CLOUD.npCloud ? ' checked' : ''}><span><i class="cdot" style="--cd:${v.dot}"></i><b>${v.label}</b><small>${CAT[k].length} services</small></span></label>`).join('')}</div></div>
   <p class="muted" style="font-size:12.5px;margin:0 0 12px">Creates dev, staging and prod environments. Production applies need an approval.</p>
   <button class="btn pri" style="width:100%">Create project</button></form>`);
  setTimeout(() => $('np-name')?.focus(), 40);
  $('npf').onsubmit = async e => {
    e.preventDefault();
    const cloud = document.querySelector('[name=np-cloud]:checked').value;
    const r = await act(() => api('POST', orgUrl('/projects'), { name: $('np-name').value, cloud }), 'Project created');
    if (!r) return;
    closeDlg(); await loadOrg(); await openProject(r.project.id, false, 'design');
    if (opt.tpl) { S.ltab = 'tpl'; render(); }
    if (opt.imp) { S.page = 'drift'; render(); }
  };
}

// ---------- deploy: Git, environments, runs
CPAGES.deploy = function () {
  if (!CLOUD.project) { S.page = 'projects'; return CPAGES.projects(); }
  const P = CLOUD.project, plan = CLOUD.info?.plan, canApply = plan?.features?.includes('apply');
  if (!CLOUD.git) { api('GET', orgUrl('/git')).then(g => { CLOUD.git = g; render(); }).catch(() => {}); }
  if (!CLOUD.runsLoaded) { CLOUD.runsLoaded = true; loadRuns(); }
  if (!CLOUD.vars) { CLOUD.vars = {}; Promise.all(CLOUD.envs.map(e => api('GET', projUrl(`/environments/${e.id}/variables`)).then(r => { CLOUD.vars[e.id] = r.variables; }).catch(() => { CLOUD.vars[e.id] = []; }))).then(() => S.page === 'deploy' && render()); }
  const g = CLOUD.git, conn = g?.connections || [];
  const hi = sevCount('high'), med = sevCount('med'), low = sevCount('low');
  // Two identities per environment: a read-only one for plans (customer code runs before approval) and a
  // write one that is used only for an approved apply. Subjects end in :phase:plan / :phase:apply.
  const authFields = { aws: [['aws_plan_role_arn', 'Plan role ARN (read-only)', 'arn:aws:iam::123456789012:role/bunyaad-plan'], ['aws_role_arn', 'Apply role ARN', 'arn:aws:iam::123456789012:role/bunyaad-apply']],
    azure: [['azure_plan_client_id', 'Plan client ID (Reader)', ''], ['azure_client_id', 'Apply client ID', ''], ['azure_tenant_id', 'Tenant ID', ''], ['azure_subscription_id', 'Subscription ID', '']],
    gcp: [['gcp_workload_provider', 'Workload identity provider', 'projects/123/locations/global/workloadIdentityPools/bunyaad/providers/bunyaad'], ['gcp_plan_service_account', 'Plan service account (Viewer)', ''], ['gcp_service_account', 'Apply service account', '']] }[P.cloud] || [];
  $('main').innerHTML = `<div class="page">${pageHead(`Deploy ${esc(P.name)}`, `Version ${CLOUD.version || '·'} saved${isDirty() ? ' · <b>unsaved changes on the board</b>' : ''}. Code goes to Git as a pull request; runs use OpenTofu with short-lived cloud tokens.`,
    `<button class="btn" data-cl="save">${isDirty() ? 'Save changes' : 'Saved'}</button>`)}
  <div class="grid g2" style="margin-bottom:14px">
   <div class="card"><div class="hd"><div><h2>Pull request</h2><small>Generated files, cost and check results go to your repository for review.</small></div></div><div class="bd">
    ${conn.length ? `<p class="muted" style="margin:0 0 10px">Connected: ${conn.map(c => `<b>${esc(c.provider)}</b> (${esc(c.account)})`).join(', ')}</p>` :
      `<p class="muted" style="margin:0 0 10px">Connect GitHub or GitLab once for the whole organization.</p>
       ${g?.github_app ? `<a class="btn" href="${orgUrl('/git/github/install')}">Install the GitHub App</a>` : ''}
       <form id="gtok" class="cl-inline"><select class="inp" id="g-prov" aria-label="Provider"><option value="github">GitHub</option><option value="gitlab">GitLab</option></select>
       <input class="inp" id="g-token" type="password" placeholder="Access token with repo write" aria-label="Access token"><button class="btn">Connect</button></form>`}
    <form id="grepo"><div class="grid g3" style="gap:8px">
     <div class="field"><label for="g-repo">Repository (owner/name)</label><input class="inp" id="g-repo" value="${esc(P.git_repo || '')}" placeholder="acme/infra"></div>
     <div class="field"><label for="g-branch">Base branch</label><input class="inp" id="g-branch" value="${esc(P.git_branch)}"></div>
     <div class="field"><label for="g-path">Folder</label><input class="inp" id="g-path" value="${esc(P.git_path)}"></div></div>
     <button class="btn sm">Save repository settings</button></form>
    <div class="rowx" style="margin-top:12px"><p>Open a pull request for version ${CLOUD.version || '·'}<small>${hi} high · ${med} medium · ${low} low findings will be listed in it.</small></p>
     <button class="btn pri" data-cl="pr"${!P.git_repo || !conn.length ? ' disabled' : ''}>Open pull request</button></div>
    <div class="rowx"><p>Import existing Terraform<small>Reads the .tf files in ${P.git_repo ? `<span class="mono">${esc(P.git_repo)}${P.git_path ? '/' + esc(P.git_path) : ''}</span>` : 'the repository'} and draws them on the diagram. Read-only.</small></p>
     <button class="btn" data-cl="import"${!P.git_repo || !conn.some(c => c.provider === 'github') ? ' disabled title="Connect GitHub and choose a repository first"' : ''}>Import from GitHub</button></div>
    ${CLOUD.prUrl ? `<p class="cl-note">Opened: <a href="${esc(CLOUD.prUrl)}" target="_blank" rel="noopener">${esc(CLOUD.prUrl)}</a></p>` : ''}
   </div></div>
   <div class="card"><div class="hd"><div><h2>Environments</h2><small>Bunyaad runs OpenTofu with a 1-hour token your cloud trusts. No keys are stored.</small></div></div><div class="bd">
    ${CLOUD.envs.map(e => `<div class="cl-env"><div class="rowx" style="border:0;padding:0 0 6px"><p><b>${esc(e.name)}</b><small>${e.requires_approval ? 'Apply needs an approval' : 'Apply runs straight away'}${e.drift_hours ? ` · drift check every ${e.drift_hours} h` : ''}${e.agent_pool_id ? ' · self-hosted runner' : ''}</small></p>
      <span><button class="btn sm" data-cl="run" data-env="${esc(e.name)}" data-kind="plan">Plan</button> <button class="btn sm pri" data-cl="run" data-env="${esc(e.name)}" data-kind="apply"${canApply ? '' : ' disabled title="Apply needs the Team plan"'}>Apply</button></span></div>
      <details data-det="${e.id}"${CLOUD.openDet?.has(e.id) ? ' open' : ''}><summary class="muted" style="cursor:pointer;font-size:13px">Cloud access and rules</summary><form class="cl-envf" data-env="${e.id}">
       <p class="muted" style="font-size:12.5px;margin:0 0 8px">${e.agent_pool_id ? 'Self-hosted runner: your runner uses its own cloud credentials. Bunyaad does not limit what plans can do with them.' : 'Bunyaad runners: plans get only the read-only identity, applies the apply identity after approval. Stored cloud keys and provider credentials are refused.'}</p>
       ${authFields.map(([k, l, ph]) => `<div class="field"><label for="${e.id}-${k}">${l}</label><input class="inp" id="${e.id}-${k}" name="${k}" value="${esc(e.cloud_auth?.[k] || '')}" placeholder="${esc(ph)}"></div>`).join('') || '<p class="muted">This cloud uses credentials on a self-hosted runner.</p>'}
       <label class="cl-check"><input type="checkbox" name="requires_approval"${e.requires_approval ? ' checked' : ''}> Require approval for apply</label>
       <div class="field"><label for="${e.id}-drift">Drift check every (hours, empty = off)</label><input class="inp" id="${e.id}-drift" name="drift_hours" inputmode="numeric" value="${e.drift_hours || ''}"></div>
       <button class="btn sm">Save environment</button>
       <h4 style="margin:14px 0 6px;font-size:13px">Variables</h4>
       ${(CLOUD.vars[e.id] || []).map(v => `<div class="rowx" style="padding:6px 0"><p class="mono" style="font-size:12.5px">${esc(v.name)}<small>${v.sensitive ? 'secret, write-only' : esc(v.value)}</small></p><button type="button" class="btn sm ghost" data-cl="var-del" data-env="${e.id}" data-name="${esc(v.name)}">Delete</button></div>`).join('') || '<p class="muted" style="font-size:12.5px">Loading…</p>'}
       <div class="cl-inline"><input class="inp" name="v_name" placeholder="name, e.g. db_password" aria-label="Variable name"><input class="inp" name="v_value" placeholder="value" aria-label="Variable value"><label class="cl-check" style="margin:0"><input type="checkbox" name="v_secret" checked> secret</label><button type="button" class="btn sm" data-cl="var-add" data-env="${e.id}">Add</button></div>
       <p class="muted" style="font-size:12px">Trust issuer <span class="mono">${esc(location.origin)}</span>: the plan identity with subject <span class="mono">org:${esc(CLOUD.org.slug)}:project:${esc(P.name)}:env:${esc(e.name)}:phase:plan</span>, the apply identity with <span class="mono">…:phase:apply</span> only. Without a plan identity, plans refuse to run.</p></form></details></div>`).join('')}
   </div></div></div>
  <div class="card"><div class="hd"><div><h2>Runs</h2><small>Plan shows what will change; apply makes the change. Logs stream live.</small></div><button class="btn sm ghost" data-cl="runs-refresh">Refresh</button></div>
   <div class="bd scrollx"><table class="tbl"><thead><tr><th>When</th><th>Kind</th><th>Environment</th><th>Version</th><th>Status</th><th>Result</th><th></th></tr></thead><tbody>
   ${CLOUD.runs.map(r => `<tr><td>${when(r.created_at)}</td><td>${esc(r.kind)}</td><td>${esc(r.environment)}</td><td>v${r.version}</td><td><span class="pill ${r.status === 'succeeded' ? 'g' : r.status === 'failed' ? 'h' : 'm'}">${esc(r.status.replace('_', ' '))}</span></td>
     <td>${r.summary ? (r.summary.error ? esc(r.summary.error) : r.kind === 'drift' ? (r.summary.drift ? 'Drift found' : 'No drift') : `+${r.summary.add} ~${r.summary.change} −${r.summary.destroy}`) : '·'}</td>
     <td><button class="btn sm" data-cl="log" data-id="${r.id}">Logs</button>${r.status === 'needs_approval' ? ` <button class="btn sm pri" data-cl="review" data-id="${r.id}">Review plan</button>` : ''}${['queued', 'needs_approval'].includes(r.status) ? ` <button class="btn sm ghost" data-cl="cancel" data-id="${r.id}">Cancel</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No runs yet. Save the design, then press Plan.</td></tr>'}
   </tbody></table>
   ${CLOUD.run ? `<h3 style="margin:16px 0 6px;font-size:14px">Run ${esc(CLOUD.run.kind)} on ${esc(CLOUD.run.environment)} · ${esc(CLOUD.run.status)}</h3><pre class="cl-log" id="runlog">${esc(CLOUD.logs.map(l => l.line).join('\n')) || 'Waiting for a runner…'}</pre>` : ''}
  </div></div></div>`;
  const lg = $('runlog'); if (lg) lg.scrollTop = lg.scrollHeight;
  $('grepo').onsubmit = async e => { e.preventDefault(); const r = await act(() => api('PATCH', projUrl(''), { git_repo: $('g-repo').value.trim() || null, git_branch: $('g-branch').value.trim() || 'main', git_path: $('g-path').value.trim() }), 'Repository saved'); if (r) { CLOUD.project = r.project; render(); } };
  if ($('gtok')) $('gtok').onsubmit = async e => { e.preventDefault(); const r = await act(() => api('POST', orgUrl('/git/token'), { provider: $('g-prov').value, token: $('g-token').value }), 'Connected'); if (r) { CLOUD.git = null; render(); } };
  document.querySelectorAll('.cl-envf').forEach(f => f.onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(f), cloud_auth = {};
    for (const [k] of authFields) { const v = String(fd.get(k) || '').trim(); if (v) cloud_auth[k] = v; }
    const dh = String(fd.get('drift_hours') || '').trim();
    const r = await act(() => api('PATCH', projUrl(`/environments/${f.dataset.env}`), { cloud_auth, requires_approval: fd.get('requires_approval') === 'on', drift_hours: dh ? Number(dh) : null }), 'Environment saved');
    if (r) { CLOUD.envs = CLOUD.envs.map(x => x.id === r.environment.id ? r.environment : x); render(); }
  });
};

async function loadRuns() { const r = await act(() => api('GET', projUrl('/runs'))); if (r) { CLOUD.runs = r.runs; if (S.page === 'deploy') render(); } }
async function watchRun(id) {
  clearTimeout(CLOUD.poll); CLOUD.logs = []; CLOUD.run = { id, kind: '', environment: '', status: 'loading' };
  const tick = async () => {
    const r = await api('GET', orgUrl(`/runs/${id}?after=${CLOUD.logs.at(-1)?.seq || 0}`)).catch(() => null);
    if (!r || S.page !== 'deploy' || CLOUD.run?.id !== id) return;
    CLOUD.run = r.run; CLOUD.logs.push(...r.logs);
    const done = ['succeeded', 'failed', 'canceled'].includes(r.run.status);
    if (done) await loadRuns(); else render();
    if (!done) CLOUD.poll = setTimeout(tick, 1500);
  };
  tick();
}

// ---------- team: members, invites, tokens, audit
CPAGES.team = function () {
  if (!CLOUD.team) { Promise.all([api('GET', orgUrl('/members')), api('GET', orgUrl('/tokens')).catch(() => ({ tokens: [] })),
    api('GET', orgUrl('/audit')).catch(() => ({ events: [] }))]).then(([m, t, a]) => { CLOUD.team = m; CLOUD.tokens = t.tokens; CLOUD.audit = a.events; render(); }); }
  const role = CLOUD.info?.role, admin = role === 'owner' || role === 'admin', T = CLOUD.team;
  const roles = ['owner', 'admin', 'developer', 'viewer', 'billing'];
  $('main').innerHTML = `<div class="page">${pageHead('Team', `${esc(CLOUD.org.name)} · your role: ${esc(role || '')}`, '')}
  <div class="grid g2" style="margin-bottom:14px"><div class="card"><div class="hd"><div><h2>Members</h2><small>${CLOUD.info?.plan?.maxUsers ? `${CLOUD.info.usage.members} of ${CLOUD.info.plan.maxUsers} on the ${esc(CLOUD.info.plan.name)} plan` : 'Unlimited users on your plan'}</small></div></div><div class="bd">
   ${T ? T.members.map(m => `<div class="rowx"><p>${esc(m.name || m.email)}<small>${esc(m.email)}</small></p><span>${admin ? `<select class="inp" style="min-height:30px;width:auto" data-cl-role="${m.user_id}" aria-label="Role of ${esc(m.email)}">${roles.map(r => `<option${r === m.role ? ' selected' : ''}>${r}</option>`).join('')}</select> <button class="btn sm ghost" data-cl="rm" data-id="${m.user_id}">Remove</button>` : `<span class="pill">${esc(m.role)}</span>`}</span></div>`).join('')
     + T.invites.map(i => `<div class="rowx"><p>${esc(i.email)}<small>Invited as ${esc(i.role)} · expires ${when(i.expires_at)}</small></p><span class="pill m">pending</span></div>`).join('') : '<div class="empty">Loading…</div>'}
   ${admin ? `<form id="inv" class="cl-inline" style="margin-top:12px"><input class="inp" id="inv-email" type="email" placeholder="name@company.com" aria-label="Email to invite" required><select class="inp" id="inv-role" aria-label="Role">${roles.slice(1).map(r => `<option${r === 'developer' ? ' selected' : ''}>${r}</option>`).join('')}</select><button class="btn pri">Invite</button></form>` : ''}
  </div></div>
  <div class="card"><div class="hd"><div><h2>API tokens</h2><small>For CI pipelines and the state backend. Shown once; stored only as a hash.</small></div></div><div class="bd">
   ${CLOUD.newToken ? `<p class="cl-note">Copy this token now: <span class="mono" style="word-break:break-all">${esc(CLOUD.newToken)}</span></p>` : ''}
   ${(CLOUD.tokens || []).map(t => `<div class="rowx"><p>${esc(t.name)}<small>${esc(t.role)} · expires ${when(t.expires_at)} · last used ${when(t.last_used_at)}</small></p><button class="btn sm ghost" data-cl="revoke" data-id="${t.id}">Revoke</button></div>`).join('') || '<p class="muted">No tokens.</p>'}
   <form id="tok" class="cl-inline" style="margin-top:12px"><input class="inp" id="tok-name" placeholder="Token name, e.g. github-actions" aria-label="Token name" required><select class="inp" id="tok-role" aria-label="Token role"><option>developer</option><option>viewer</option>${admin ? '<option>admin</option>' : ''}</select><button class="btn">Create token</button></form>
  </div></div></div>
  ${admin ? `<div class="card"><div class="hd"><div><h2>Audit log</h2><small>Every change, who made it and from where. It cannot be edited.</small></div><a class="btn sm" href="${orgUrl('/audit?format=csv')}">Export CSV</a></div><div class="bd scrollx"><table class="tbl"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th></tr></thead><tbody>
   ${(CLOUD.audit || []).slice(0, 50).map(a => `<tr><td>${when(a.at)}</td><td>${esc(a.actor || a.actor_kind)}</td><td class="mono" style="font-size:12.5px">${esc(a.action)}</td><td>${esc(a.target_type || '')} ${esc(String(a.target_id || '').slice(0, 40))}</td></tr>`).join('')}</tbody></table></div></div>` : ''}</div>`;
  if ($('inv')) $('inv').onsubmit = async e => { e.preventDefault(); if (await act(() => api('POST', orgUrl('/invites'), { email: $('inv-email').value, role: $('inv-role').value }), 'Invitation sent')) { CLOUD.team = null; render(); } };
  $('tok').onsubmit = async e => { e.preventDefault(); const r = await act(() => api('POST', orgUrl('/tokens'), { name: $('tok-name').value, role: $('tok-role').value })); if (r) { CLOUD.newToken = r.token; CLOUD.team = null; render(); } };
};

// ---------- plan and billing
CPAGES.billing = function () {
  if (!CLOUD.billing) { Promise.all([api('GET', orgUrl('/billing')), api('GET', '/api/plans'), api('GET', '/api/billing/config')]).then(([b, p, c]) => { CLOUD.billing = b; CLOUD.plans = p; CLOUD.cfg = c; render(); }).catch(e => toast(e.message)); }
  const B = CLOUD.billing, P = CLOUD.plans, cur = B?.plan?.id;
  const price = p => p.usdPerUserMonth === null ? 'Custom' : p.usdPerUserMonth === 0 ? '$0' : `$${p.usdPerUserMonth}`;
  const feat = { git_pr: 'Git pull requests', apply: 'Managed plan and apply', approvals: 'Approvals for production', drift: 'Drift detection', sso: 'Single sign-on (SAML, coming soon)', agents: 'Self-hosted runners', audit_export: 'Audit log export', custom_policies: 'Custom policies' };
  $('main').innerHTML = `<div class="page">${pageHead('Plan & billing', B ? `You are on <b>${esc(B.plan.name)}</b>${B.subscription_status ? ` · ${esc(B.subscription_status)}` : ''}. Runs this month: ${B.usage.runs} of ${B.usage.included}${B.usage.overage_runs ? ` · ${B.usage.overage_runs} extra (${money(B.usage.overage_usd)})` : ''}.` : 'Loading…', B?.has_customer && B.can_manage ? '<button class="btn" data-cl="portal">Manage payment and invoices</button>' : '')}
  <div class="grid g4" style="margin-bottom:14px">${P ? P.plans.map(p => `<div class="card kpi cl-plan${p.id === cur ? ' on' : ''}"><div class="l">${esc(p.name)}</div><div class="v">${price(p)}</div><div class="s">${p.usdPerUserMonth ? 'per user per month' : p.usdPerUserMonth === 0 ? 'forever' : 'annual contract'}</div>
    <ul class="cl-ul"><li>${p.maxUsers ? `Up to ${p.maxUsers} users` : 'Unlimited users'}</li><li>${p.maxProjects ? `${p.maxProjects} projects` : 'Unlimited projects'}</li><li>${p.runsPerMonth.toLocaleString()} runs a month${p.overageUsdPerRun ? `, then $${p.overageUsdPerRun} each` : ''}</li>${p.features.map(f => `<li>${feat[f]}</li>`).join('')}</ul>
    ${p.id === cur ? '<span class="pill g">Current plan</span>' : p.id === 'enterprise' ? '<a class="btn sm" href="mailto:sales@bunyaad.dev">Talk to us</a>' : p.id === 'free' ? '' : `<button class="btn sm pri" data-cl="buy" data-plan="${p.id}"${B?.can_manage ? '' : ' disabled'}>Choose ${esc(p.name)}</button>`}</div>`).join('') : ''}</div>
  ${P ? `<div class="card"><div class="hd"><div><h2>How the price compares</h2><small>Published list prices of the closest alternatives, USD.</small></div></div><div class="bd scrollx"><table class="tbl"><thead><tr><th>Product</th><th>Their price</th><th>Unit</th></tr></thead><tbody>${P.competitors.map(c => `<tr><td>${esc(c.name)}</td><td>$${c.usd}</td><td>${esc(c.unit)}</td></tr>`).join('')}
   <tr><td><b>Bunyaad Team</b></td><td><b>$15</b></td><td>per user per month, 250 runs included, then $0.45 per run</td></tr></tbody></table></div></div>` : ''}</div>`;
};

async function checkout(planId) {
  const c = CLOUD.cfg;
  if (!c?.enabled) return toast('Payments are not switched on for this installation yet');
  const priceId = c.prices[`${planId}_month`];
  if (!priceId) return toast('This plan has no price configured');
  if (!window.Paddle) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://cdn.paddle.com/paddle/v2/paddle.js'; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
  if (c.environment !== 'production') Paddle.Environment.set('sandbox');
  Paddle.Initialize({ token: c.client_token, eventCallback: e => { if (e.name === 'checkout.completed') setTimeout(async () => { CLOUD.billing = null; await loadOrg(); render(); }, 3000); } });
  Paddle.Checkout.open({ items: [{ priceId, quantity: Math.max(1, CLOUD.info?.usage?.members || 1) }], customer: { email: CLOUD.me.user.email }, customData: { org_id: CLOUD.org.id } });
}

// ---------- top bar additions and actions
function cloudTop() {
  if (!CLOUD.on || !CLOUD.me) return '';
  const u = CLOUD.me.user, ini = (u.name || u.email).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(x => x[0].toUpperCase()).join('');
  const save = CLOUD.project && inProject() ? `<button class="btn sm${isDirty() ? ' pri' : ''}" data-cl="save" title="Ctrl+S">${isDirty() ? 'Save' : `Saved · v${CLOUD.version}`}</button>` : '';
  return `${save}<details class="acct"><summary aria-label="Account menu"><span class="av" style="--avc:#4338ca">${esc(ini)}</span></summary><div class="menu" role="menu">
   <div class="mh"><b>${esc(u.name || u.email)}</b><small>${esc(u.email)}</small></div>
   <div class="ms">Organizations</div>${CLOUD.me.orgs.map(o => `<button role="menuitem" data-cl="org" data-id="${o.id}"${o.id === CLOUD.org?.id ? ' aria-current="true"' : ''}>${esc(o.name)}<small>${esc(o.role)}</small></button>`).join('')}
   <button role="menuitem" data-cl="org-new">+ New organization</button><hr>
   <button role="menuitem" data-page="team">Team</button><button role="menuitem" data-page="billing">Plan &amp; billing</button><button role="menuitem" data-page="catalog">Service catalog</button><button role="menuitem" data-page="modules">Modules</button><hr>
   <button role="menuitem" data-cl="logout">Sign out</button></div></details>`;
}

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-cl]');
  if (!b || CLOUD.busy) return;
  const a = b.dataset.cl, id = b.dataset.id;
  e.preventDefault(); e.stopPropagation();
  if (a === 'auth-mode') { const f = $('auth'); const up = f.dataset.mode !== 'signup'; f.dataset.mode = up ? 'signup' : 'login'; $('a-namef').hidden = !up; $('authh').textContent = up ? 'Create your Bunyaad account' : 'Sign in to Bunyaad'; $('a-go').textContent = up ? 'Create account' : 'Sign in'; b.textContent = up ? 'I already have an account' : 'Create an account'; $('a-pw').autocomplete = up ? 'new-password' : 'current-password'; }
  else if (a === 'auth-magic') { const em = $('a-email').value; if (!em) return toast('Type your email first'); await act(() => api('POST', '/api/auth/magic', { email: em }), 'Check your inbox for a sign-in link'); }
  else if (a === 'org' || a === 'org-new') {
    document.querySelector('details.acct')?.removeAttribute('open');
    if (a === 'org-new') { const name = prompt('Name of the new organization'); if (!name) return; const r = await act(() => api('POST', '/api/orgs', { name }), 'Organization created'); if (!r) return; CLOUD.me = r; CLOUD.org = r.orgs.find(o => o.id === r.id); }
    else CLOUD.org = CLOUD.me.orgs.find(o => o.id === id);
    CLOUD.project = null; try { sessionStorage.removeItem('bny_project'); } catch {}
    await loadOrg(); S.page = 'projects'; render();
  }
  else if (a === 'logout') { await api('POST', '/api/auth/logout'); try { sessionStorage.clear(); } catch {} location.reload(); }
  else if (a === 'open') openProject(id);
  else if (a === 'new-project') newProjectDialog({ tpl: b.dataset.tpl, imp: b.dataset.imp });
  else if (a === 'save') saveProject();
  else if (a === 'import') {
    const P = CLOUD.project;
    const r = await act(() => api('POST', orgUrl('/git/github/import'), { repo: P.git_repo, ref: P.git_branch || undefined, path: P.git_path || undefined }));
    if (!r) return;
    if (!r.files.length) { toast(`No .tf files found in ${r.repo}${r.path ? '/' + r.path : ''} on ${r.ref}`); return; }
    importHCL(r.files.map(f => `# file: ${f.path}\n${f.content}`).join('\n\n'), { source: `${r.repo}@${r.ref}`, skipped: r.skipped });
  }
  else if (a === 'pr') { if (isDirty() && !(await saveProject())) return; const r = await act(() => api('POST', projUrl('/pull-requests'), { checks: { high: sevCount('high'), medium: sevCount('med'), low: sevCount('low') } }), 'Pull request opened'); if (r) { CLOUD.prUrl = r.url; render(); } }
  else if (a === 'run') { if (isDirty() && !(await saveProject())) return; const r = await act(() => api('POST', projUrl('/runs'), { environment: b.dataset.env, kind: b.dataset.kind }), b.dataset.kind === 'plan' ? 'Plan queued' : 'Apply requested'); if (r) { await loadRuns(); watchRun(r.run.id); } }
  else if (a === 'log') watchRun(id);
  else if (a === 'review') reviewPlan(id);
  else if (a === 'approve') {
    const f = $('rvf'), confirm = f?.querySelector('[name=confirm]')?.value;
    if (await act(() => api('POST', orgUrl(`/runs/${id}/approve`), { plan_sha256: b.dataset.sha, ...(confirm !== undefined ? { confirm } : {}) }), 'Approved: this exact plan will be applied')) { closeDlg(); await loadRuns(); watchRun(id); }
  }
  else if (a === 'reject') { if (await act(() => api('POST', orgUrl(`/runs/${id}/reject`), {}), 'Plan rejected')) { closeDlg(); loadRuns(); } }
  else if (a === 'cancel') { if (await act(() => api('POST', orgUrl(`/runs/${id}/cancel`)), 'Canceled')) loadRuns(); }
  else if (a === 'runs-refresh') loadRuns();
  else if (a === 'var-add') {
    const f = b.closest('form'), name = f.v_name.value.trim(), value = f.v_value.value;
    if (!name) return toast('Give the variable a name');
    if (await act(() => api('PUT', projUrl(`/environments/${b.dataset.env}/variables/${encodeURIComponent(name)}`), { value, sensitive: f.v_secret.checked }), 'Variable saved')) { CLOUD.vars = null; render(); }
  }
  else if (a === 'var-del') { if (await act(() => api('DELETE', projUrl(`/environments/${b.dataset.env}/variables/${encodeURIComponent(b.dataset.name)}`)), 'Variable deleted')) { CLOUD.vars = null; render(); } }
  else if (a === 'rm') { if (confirm('Remove this member from the organization?') && await act(() => api('DELETE', orgUrl(`/members/${id}`)), 'Member removed')) { CLOUD.team = null; render(); } }
  else if (a === 'revoke') { if (await act(() => api('DELETE', orgUrl(`/tokens/${id}`)), 'Token revoked')) { CLOUD.team = null; CLOUD.newToken = null; render(); } }
  else if (a === 'buy') checkout(b.dataset.plan).catch(err => toast(err.message));
  else if (a === 'portal') { const r = await act(() => api('POST', orgUrl('/billing/portal'))); if (r) window.open(r.url, '_blank', 'noopener'); }
}, true);

document.addEventListener('change', async e => {
  const t = e.target;
  if (t.dataset.clRole) {
    if (await act(() => api('PATCH', orgUrl(`/members/${t.dataset.clRole}`), { role: t.value }), 'Role changed')) { CLOUD.team = null; render(); }
  }
});

document.addEventListener('toggle', e => { const d = e.target; if (d.dataset?.det) { CLOUD.openDet = CLOUD.openDet || new Set(); d.open ? CLOUD.openDet.add(d.dataset.det) : CLOUD.openDet.delete(d.dataset.det); } }, true);
document.addEventListener('keydown', e => { if (CLOUD.on && CLOUD.project && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveProject(); } });
window.addEventListener('beforeunload', e => { if (CLOUD.on && isDirty()) { e.preventDefault(); e.returnValue = ''; } });

// ---------- reviewed-plan approval: what the approver sees is read by the server from the exact plan file
const ACT = { create: ['+', 'dn', 'create'], update: ['~', '', 'update in place'], replace: ['±', 'up', 'replace (destroy, then create)'], delete: ['−', 'up', 'destroy'], forget: ['·', '', 'forget'] };
async function reviewPlan(id) {
  const r = await act(() => api('GET', orgUrl(`/runs/${id}`)));
  if (!r) return;
  const run = r.run, P = run.plan_summary || { counts: {}, changes: [], warnings: [] }, c = P.counts || {};
  const destructive = (c.delete || 0) + (c.replace || 0) > 0, prodConfirm = destructive && run.environment === 'prod';
  const mine = run.requested_by_id === CLOUD.me?.user?.id;
  const cost = P.cost && P.cost.after != null ? `${money(P.cost.after)}/mo${P.cost.before != null ? ` (${P.cost.after >= P.cost.before ? '+' : '−'}${money(Math.abs(P.cost.after - P.cost.before))} vs last apply)` : ''} · ${esc(P.cost.basis)}` : 'No reliable estimate';
  openDlg(`Review plan · ${run.kind} to ${run.environment}`, `<div class="mb" id="rvf">
    <p class="muted" style="margin-top:0">Version ${run.version} · requested by ${esc(run.requested_by || 'unknown')} · expires ${when(run.plan_expires_at)}<br>
      Plan <span class="mono">${esc((run.plan_sha256 || '').slice(0, 16))}…</span> — read by Bunyaad from the plan file that will be applied, byte for byte.</p>
    <div class="rv-counts">${['create', 'update', 'replace', 'delete'].map(k => `<div class="rv-count"><span>${ACT[k][2].split(' (')[0]}</span><b class="${c[k] ? ACT[k][1] : ''}">${c[k] || 0}</b></div>`).join('')}</div>
    ${(P.warnings || []).length ? `<div class="banner warn" style="margin-bottom:10px"><b>Before you approve</b><ul style="margin:6px 0 0;padding-left:18px">${P.warnings.slice(0, 12).map(w => `<li>${esc(w.text)}</li>`).join('')}</ul></div>` : ''}
    <p style="margin:6px 0"><b>Estimated monthly cost</b> (list prices, not your bill): ${cost}</p>
    <div class="rv-list">${(P.changes || []).map(x => `<div class="rv-row"><b class="${ACT[x.action]?.[1] || ''}">${ACT[x.action]?.[0] || '?'}</b><span class="mono">${esc(x.address)}</span><small class="muted">${ACT[x.action]?.[2] || esc(x.action)}</small></div>`).join('')}
      ${P.total_changes > (P.changes || []).length ? `<p class="muted" style="padding:8px">…and ${P.total_changes - P.changes.length} more</p>` : ''}</div>
    ${prodConfirm ? `<div class="field" style="margin-top:12px"><label for="rv-confirm">This destroys or replaces production resources. Type the project name <b>${esc(CLOUD.project?.name || '')}</b> to confirm</label><input class="inp" id="rv-confirm" name="confirm" autocomplete="off"></div>` : ''}
    ${mine ? '<p class="muted" style="font-size:12px">You requested this change. If your workspace has another admin, they must approve it.</p>' : ''}
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px"><button class="btn" data-cl="reject" data-id="${run.id}">Reject</button>
      <button class="btn pri" data-cl="approve" data-id="${run.id}" data-sha="${esc(run.plan_sha256 || '')}">Approve this plan</button></div></div>`);
}
