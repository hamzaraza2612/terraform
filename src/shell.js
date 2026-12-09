// ---------- App shell: top bar, project tabs, global menu, routing, help, code page, dashboard ----------
// Project pages show tabs across the top and use the full width; account-level pages show a side menu.
const PTABS = [['overview', 'Overview'], ['design', 'Diagram'], ['code', 'Code'], ['security', 'Checks'], ['cost', 'Cost'],
  ['changes', 'Changes'], ['deploy', 'Deploy'], ['drift', 'Drift'], ['activity', 'Activity'], ['settings', 'Settings']];
const GPAGES = ['projects', 'catalog', 'modules', 'team', 'billing'];
const inProject = () => !GPAGES.includes(S.page);
const cap = s => s[0].toUpperCase() + s.slice(1);
const LOGO = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="15" width="20" height="6" rx="1.6" fill="currentColor"/><rect x="5" y="8.5" width="14" height="5" rx="1.4" fill="currentColor" opacity=".55"/><rect x="8" y="2.5" width="8" height="4.5" rx="1.2" fill="var(--acc)"/></svg>';
const CHEV = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

function renderNav() {
  // A project page needs a project; in the cloud app go back to the list when none is open.
  if (CLOUD.on && !CLOUD.project && inProject()) S.page = 'projects';
  if (!CLOUD.on && S.page === 'deploy') S.page = 'overview';
  document.body.classList.toggle('inproj', inProject());
  const items = CLOUD.on
    ? [['projects', 'Projects', 'book'], ['catalog', 'Service catalog', 'mods'], ['modules', 'Modules', 'mods'], ['team', 'Team', 'users'], ['billing', 'Plan & billing', 'cost']]
    : [['overview', `${esc(S.proj.name)} (demo)`, 'home'], ['catalog', 'Service catalog', 'mods'], ['modules', 'Modules', 'mods']];
  $('nav').innerHTML = `<div class="logo">${LOGO}Bunyaad</div>` + items.map(([k, l, i]) =>
    `<button class="navb" data-page="${k}"${S.page === k ? ' aria-current="page"' : ''}>${ico(i, UI)}${l}</button>`).join('') +
    `<div class="navfoot">${CLOUD.on && CLOUD.org ? `${esc(CLOUD.org.name)} · ${esc(CLOUD.info?.plan?.name || '')} plan` : 'Demo · sample data'}</div>`;
  renderTabs();
}

function renderTabs() {
  let el = $('ptabs');
  if (!el) { el = document.createElement('nav'); el.id = 'ptabs'; el.className = 'ptabs'; el.setAttribute('aria-label', 'Project'); $('top').after(el); }
  if (!inProject()) { el.hidden = true; return; }
  el.hidden = false;
  const D = planDiff(), nc = nChanges(D), h = sevCount('high');
  const badge = { security: POL.length ? `<span class="pill ${h ? 'h' : 'm'}">${POL.length}</span>` : '', changes: nc ? `<span class="pill a">${nc}</span>` : '' };
  el.innerHTML = PTABS.filter(([k]) => k !== 'deploy' || CLOUD.on).map(([k, l]) =>
    `<button data-page="${k}"${S.page === k ? ' aria-current="page"' : ''}>${l}${badge[k] || ''}</button>`).join('');
}

function renderTopbar() {
  const proj = inProject(), home = CLOUD.on ? 'projects' : 'catalog';
  const here = (GPAGES.includes(S.page) && ({ projects: 'Projects', catalog: 'Service catalog', modules: 'Modules', team: 'Team', billing: 'Plan & billing' })[S.page]) || '';
  const me = TEAM[0];
  $('top').innerHTML = `<button class="tb-logo" data-page="${home}" aria-label="Bunyaad home">${LOGO}<span>Bunyaad</span></button>
  <nav class="tb-crumb" aria-label="Breadcrumb">
   ${CLOUD.on && CLOUD.org ? `<span class="sep">/</span><button class="tb-link" data-page="projects">${esc(CLOUD.org.name)}</button>` : ''}
   ${proj ? `<span class="sep">/</span><button class="tb-proj" data-page="${CLOUD.on ? 'projects' : 'overview'}" title="${CLOUD.on ? 'All projects' : 'Project overview'}"><i class="cdot" style="--cd:${CL[S.cloud].dot}"></i>${esc(S.proj.name)}<span class="tb-cl">${CL[S.cloud].label}</span>${CHEV}</button>
     <span class="sep">/</span><label class="tb-env"><span class="sr">Environment</span><i class="edot e-${S.env}"></i><select id="envsel">${['dev', 'staging', 'prod'].map(e => `<option value="${e}"${e === S.env ? ' selected' : ''}>${cap(e)}</option>`).join('')}</select></label>`
     : `<span class="sep">/</span><span class="tb-here">${here}</span>`}
  </nav><div class="grow"></div>
  ${proj ? `<button class="tb-search" data-sh="cmd" title="Add a service (Ctrl K)"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><span>Add a service</span><kbd>Ctrl K</kbd></button>` : ''}
  <button class="tb-ic" data-sh="help" aria-label="How to use Bunyaad" title="Help">?</button>
  ${CLOUD.on ? cloudTop() : `<div class="who"><span class="av" style="--avc:${me.c}">${me.init}</span><select id="role" aria-label="Your role (demo)">${['Admin', 'Developer', 'Viewer'].map(r => `<option${r === S.role ? ' selected' : ''}>${r}</option>`).join('')}</select></div>`}`;
}

// ---------- routing: every page has an address, so browser back/forward and refresh work
let ROUTE = '', ROUTING = false;
const INIT_HASH = location.hash;   // read before the first render rewrites the address
function routeOf() { return CLOUD.on && CLOUD.project && inProject() ? `#/p/${CLOUD.project.id}/${S.page}` : `#/${S.page}`; }
function syncRoute() {
  if (ROUTING) return;
  const r = routeOf();
  if (r === location.hash) { ROUTE = r; return; }
  if (!ROUTE) history.replaceState(null, '', r); else history.pushState(null, '', r);
  ROUTE = r;
}
const VALID = new Set([...PTABS.map(t => t[0]), ...GPAGES]);
function parseRoute(h = location.hash) {
  const m = h.match(/^#\/p\/([0-9a-f-]{36})\/(\w+)/);
  if (m) return { project: m[1], page: VALID.has(m[2]) ? m[2] : 'overview' };
  const p = (h.match(/^#\/(\w+)/) || [])[1];
  return p && VALID.has(p) ? { page: p } : null;
}
async function goRoute(r) {
  if (!r) return;
  ROUTING = true;
  try {
    if (r.project && CLOUD.on && CLOUD.project?.id !== r.project) { if (!(await openProject(r.project, true))) { S.page = 'projects'; } else S.page = r.page; }
    else S.page = r.page;
    render();
  } finally { ROUTING = false; ROUTE = routeOf(); if (location.hash !== ROUTE) history.replaceState(null, '', ROUTE); }
}
window.addEventListener('popstate', () => goRoute(parseRoute()));

// ---------- help: a small popup instead of a side panel
function showHelp(auto) {
  closeHelp();
  const el = document.createElement('div');
  el.className = 'helppop'; el.id = 'helppop'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'How to use the designer');
  el.innerHTML = `<div class="hp-hd"><b>How to use the designer</b><button class="tb-ic" data-sh="help-close" aria-label="Close">×</button></div>
   <ol><li>Add services from the left list, press <kbd>Ctrl K</kbd>, or describe what you need in the box above the board.</li>
   <li>Click a resource to change its settings; drag from its edge to connect it to another.</li>
   <li>The code is written for you below the board and in the <b>Code</b> tab.</li>
   <li>${CLOUD.on ? 'Save, then open a pull request or run a plan in <b>Deploy</b>.' : 'Open <b>Changes</b> to review the plan and ship.'}</li></ol>
   <p class="muted">Shortcuts: <kbd>Ctrl K</kbd> add · <kbd>Delete</kbd> remove · <kbd>Ctrl Z</kbd> undo${CLOUD.on ? ' · <kbd>Ctrl S</kbd> save' : ''}</p>
   <button class="btn pri sm" data-sh="help-close">Got it</button>`;
  document.body.appendChild(el);
  if (auto) try { localStorage.setItem('bny_help_seen', '1'); } catch {}
}
function closeHelp() { $('helppop')?.remove(); }

// ---------- cloud conversion lives in Settings, behind a preview and a confirmation
function convertPreview(to) {
  const V = vis(), ok = [], miss = [];
  for (const n of V) { const e = E(n); if (!e) continue; (CAT[to].some(x => x.eq === e.eq) ? ok : miss).push(n); }
  return { ok, miss };
}
function openConvert() {
  if (!guard('edit')) return;
  const tiles = Object.entries(CL).filter(([k]) => k !== S.cloud).map(([k, v]) => {
    const p = convertPreview(k);
    return `<button class="cv-tile" data-sh="convert:${k}"><i class="cdot" style="--cd:${v.dot}"></i><b>${v.label}</b><small>${p.ok.length} of ${p.ok.length + p.miss.length} resources map${p.miss.length ? `; no equivalent for ${[...new Set(p.miss.map(n => E(n).label))].slice(0, 3).join(', ')}` : ''}</small></button>`;
  }).join('');
  openDlg('Convert to another cloud', `<div class="mb"><p class="muted" style="margin-top:0">The whole design is rebuilt with the matching services of the new cloud, then Bunyaad applies its safe automatic fixes.
   Resources without an equivalent are remembered and come back if you convert back. You can undo with <kbd>Ctrl Z</kbd>.</p><div class="cv-grid">${tiles}</div></div>`);
}
async function doConvert(to) {
  closeDlg();
  const before = POL.length;
  convert(to);
  POL = policies();
  const fx = POL.filter(fixable);
  for (const p of fx) p.fix();
  POL = policies();
  render();
  toast(`Converted to ${CL[to].label}: ${S.nodes.length} resources${fx.length ? `, ${fx.length} automatic fixes applied` : ''}`);
  if (CLOUD.on && CLOUD.project) {
    const r = await act(() => api('PATCH', projUrl(''), { cloud: to, region: S.region[to] || CL[to].def }));
    if (r) { CLOUD.project = r.project; await saveProject(`Converted to ${CL[to].label}`); }
  }
  void before;
}

// ---------- Code page: all generated files, full width
CPAGES.code = function () {
  const F = files(), names = Object.keys(F);
  if (!F[S.file]) S.file = names[0];
  const lines = F[S.file].split('\n').length;
  $('main').innerHTML = `<div class="codepg"><aside class="cp-files"><div class="cp-h">Files</div>${names.map(k => `<button class="cp-f" data-f="${k}"${k === S.file ? ' aria-current="true"' : ''}><span class="mono">${esc(k)}</span><small>${F[k].split('\n').length}</small></button>`).join('')}
   <div class="cp-note">${S.engine === 'opentofu' ? 'OpenTofu' : 'Terraform'} · change in Settings. Edit the design and this code updates.</div></aside>
   <section class="cp-main"><div class="cp-bar"><span class="mono">${esc(S.file)}</span><small class="muted">${lines} lines</small><span class="grow"></span>
    <button class="btn sm" id="copy">Copy</button><button class="btn sm" data-sh="dlfile">Download file</button><button class="btn sm pri" data-sh="dlzip">Download all (.zip)</button></div>
   <pre class="code cp-code">${hl(F[S.file], S.file.endsWith('.md'))}</pre></section></div>`;
};

// Minimal ZIP writer (stored, no compression): enough for a folder of text files.
function zipFiles(F) {
  const enc = new TextEncoder(), parts = [], dir = [];
  const crcT = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const le = (n, w) => { const a = new Uint8Array(w); for (let i = 0; i < w; i++) a[i] = (n >>> (8 * i)) & 255; return a; };
  let off = 0;
  for (const [name, text] of Object.entries(F)) {
    const nb = enc.encode(name), db = enc.encode(text), c = crc(db);
    const head = [le(0x04034b50, 4), le(20, 2), le(0x0800, 2), le(0, 2), le(0, 2), le(0x21, 2), le(c, 4), le(db.length, 4), le(db.length, 4), le(nb.length, 2), le(0, 2), nb];
    const cd = [le(0x02014b50, 4), le(20, 2), le(20, 2), le(0x0800, 2), le(0, 2), le(0, 2), le(0x21, 2), le(c, 4), le(db.length, 4), le(db.length, 4), le(nb.length, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 4), le(off, 4), nb];
    for (const p of head) { parts.push(p); off += p.length; } parts.push(db); off += db.length; dir.push(...cd);
  }
  const dsz = dir.reduce((s, p) => s + p.length, 0), n = Object.keys(F).length;
  return new Blob([...parts, ...dir, le(0x06054b50, 4), le(0, 2), le(0, 2), le(n, 2), le(n, 2), le(dsz, 4), le(off, 4), le(0, 2)], { type: 'application/zip' });
}
function saveBlob(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500); }

// ---------- Overview: the project at a glance
function pOverview() {
  const t = total(S.env), B = S.proj.budget, sc = score(), hi = sevCount('high'), me = sevCount('med'), lo = sevCount('low');
  const grade = sc >= 90 ? 'A' : sc >= 80 ? 'B' : sc >= 65 ? 'C' : sc >= 50 ? 'D' : 'F';
  const gcol = scoreCol(sc);
  const D = planDiff(), nc = nChanges(D), V = vis();
  const rows = S.nodes.map(n => [n, price(n)]).filter(r => r[1] > 0).sort((a, b) => b[1] - a[1]);
  const byCat = {}; for (const [n, p] of rows) { const c = E(n)?.cat || 'other'; byCat[c] = (byCat[c] || 0) + p; }
  const usage = usageCost(S.env).reduce((x, u) => x + u[2], 0); if (usage > 0) byCat.usage = usage;
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, 6), cmax = Math.max(1, ...cats.map(c => c[1]));
  const fixGain = Math.max(0, 100 - 6 * me - 2 * lo) - sc;   // score once every high finding is fixed
  const top = POL.slice().sort((a, b) => ({ high: 0, med: 1, low: 2 })[a.sev] - ({ high: 0, med: 1, low: 2 })[b.sev]).slice(0, 4);
  const R = 2 * Math.PI * 34, dash = (sc / 100) * R;
  const envRun = e => (CLOUD.runs || []).find(r => r.environment === e);
  const runPill = r => !r ? '<span class="pill">no runs yet</span>' : `<span class="pill ${r.status === 'succeeded' ? 'g' : r.status === 'failed' ? 'h' : 'm'}">${esc(r.kind)} ${esc(r.status.replace('_', ' '))}</span>`;
  if (CLOUD.on && CLOUD.project && !CLOUD.runsLoaded) { CLOUD.runsLoaded = true; loadRuns(); }
  if (CLOUD.on && CLOUD.project && !CLOUD.versions) { CLOUD.versions = []; api('GET', projUrl('/versions')).then(r => { CLOUD.versions = r.versions; if (S.page === 'overview') render(); }).catch(() => {}); }
  const empty = !S.nodes.length;
  $('main').innerHTML = `<div class="page dash">
  <div class="dh"><div><div class="dh-meta"><i class="cdot" style="--cd:${CL[S.cloud].dot}"></i>${CL[S.cloud].label} · ${esc(S.region[S.cloud] || CL[S.cloud].def)} · ${cap(S.env)}${CLOUD.on ? ` · version ${CLOUD.version || 0}${isDirty() ? ' · unsaved changes' : ''}` : ' · demo data'}</div>
    <h1>${esc(S.proj.name)}</h1></div>
   <div class="acts"><button class="btn" data-page="design">Open diagram</button>${CLOUD.on ? `<button class="btn pri" data-page="deploy">Review &amp; deploy</button>` : `<button class="btn pri" data-page="changes">Review changes${nc ? ` (${nc})` : ''}</button>`}</div></div>
  ${empty ? `<div class="card dash-empty"><h2>Start your design</h2><p class="muted">Pick a blueprint, describe what you need in one sentence, or add services one by one. Code, price and checks appear as you go.</p>
    <div class="acts"><button class="btn pri" data-page="design">Open the diagram</button><button class="btn" data-sh="cmd">Add a service</button></div></div>` : ''}
  <div class="dgrid">
   <div class="card dk health"><div class="ring"><svg viewBox="0 0 80 80" width="88" height="88" aria-hidden="true"><circle cx="40" cy="40" r="34" fill="none" stroke="var(--soft2)" stroke-width="8"/><circle cx="40" cy="40" r="34" fill="none" stroke="${gcol}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${dash} ${R}" transform="rotate(-90 40 40)"/></svg><div class="ring-v"><b${sc >= 100 ? ' style="font-size:20px"' : ''}>${sc}</b><small>/100</small></div></div>
    <div><div class="dk-l">Health</div><div class="dk-v">Grade ${grade}</div><div class="dk-s">${hi ? `Fix ${hi} high finding${hi > 1 ? 's' : ''} to gain ${fixGain} points` : POL.length ? 'No high findings. Medium ones are next.' : 'No findings.'}</div></div></div>
   <button class="card dk" data-page="security"><div class="dk-l">Open findings</div><div class="dk-v">${POL.length}</div><div class="sevs">${hi ? `<span class="pill h">${hi} high</span>` : ''}${me ? `<span class="pill m">${me} medium</span>` : ''}${lo ? `<span class="pill">${lo} low</span>` : ''}</div></button>
   <button class="card dk" data-page="cost"><div class="dk-l">Estimated monthly cost · ${S.env}</div><div class="dk-v">${money(t)}</div>${B ? `<div class="bar"><i style="width:${Math.min(100, t / B * 100)}%;background:${t > B ? 'var(--crit)' : 'var(--acc)'}"></i></div><div class="dk-s">${t > B ? `${money(t - B)} over` : `${Math.round(t / B * 100)}% of`} the ${money(B)} budget</div>` : '<div class="dk-s">No budget set</div>'}</button>
   <button class="card dk" data-page="${CLOUD.on ? 'design' : 'changes'}"><div class="dk-l">${CLOUD.on ? 'Resources' : 'Pending changes'}</div><div class="dk-v">${CLOUD.on ? V.length : nc}</div><div class="dk-s">${CLOUD.on ? `${new Set(V.map(n => E(n)?.cat)).size} kinds of service` : `${D.add.length} add · ${D.upd.length} change · ${D.del.length} remove`}</div></button>
  </div>
  <div class="dgrid2">
   <div class="card"><div class="hd"><div><h2>Fix these first</h2><small>Highest impact first. One click applies the suggested fix.</small></div><button class="btn sm ghost" data-page="security">All ${POL.length}</button></div>
    <div class="bd">${top.map(p => `<div class="fix"><span class="pill ${p.sev === 'high' ? 'h' : p.sev === 'med' ? 'm' : ''}">${p.sev === 'med' ? 'medium' : p.sev}</span><div><b>${esc(p.text)}</b><small>${esc(p.area || '')}</small></div><button class="btn sm" data-act="fixpol:${POL.indexOf(p)}">${esc(p.fl)}</button></div>`).join('') || '<div class="empty">Nothing to fix. Nice work.</div>'}</div></div>
   <button class="card mini" data-page="design" aria-label="Open the diagram"><div class="hd"><div><h2>Architecture</h2><small>${V.length} resources · click to open</small></div></div><div class="bd">${miniMap()}</div></button>
  </div>
  <div class="dgrid2">
   <div class="card"><div class="hd"><div><h2>Cost by service</h2><small>Estimated monthly cost in ${S.env}, USD</small></div><button class="btn sm ghost" data-page="cost">Details</button></div>
    <div class="bd">${cats.map(([c, v]) => `<div class="cb"><span>${c === 'usage' ? 'Usage-based' : esc((CATS[c] || [c])[0])}</span><div class="cb-t"><i style="width:${v / cmax * 100}%"></i></div><b>${money(v)}</b></div>`).join('') || '<div class="empty">No paid resources yet.</div>'}</div></div>
   ${CLOUD.on ? `<div class="card"><div class="hd"><div><h2>Environments</h2><small>Last run in each environment</small></div><button class="btn sm ghost" data-page="deploy">Deploy</button></div>
    <div class="bd">${(CLOUD.envs || []).map(e => { const r = envRun(e.name); return `<div class="envrow"><i class="edot e-${esc(e.name)}"></i><b>${esc(cap(e.name))}</b><span class="grow"></span>${runPill(r)}<small class="muted">${r ? when(r.created_at) : ''}</small></div>`; }).join('')}
    <h3 class="sub">Recent versions</h3>${(CLOUD.versions || []).slice(0, 4).map(v => `<div class="envrow"><span class="mono">v${v.version}</span><span>${esc(v.message || 'Saved')}</span><span class="grow"></span><small class="muted">${esc(v.author || '')} · ${when(v.created_at)}</small></div>`).join('') || '<p class="muted">Not saved yet.</p>'}</div></div>`
    : `<div class="card"><div class="hd"><div><h2>Recent activity</h2><small>Who changed what</small></div><button class="btn sm ghost" data-page="activity">All</button></div><div class="bd">${S.activity.slice(0, 5).map(a => `<div class="envrow"><b>${esc(a.who)}</b><span>${esc(a.what)}</span><span class="grow"></span><small class="muted">${esc(a.t)}</small></div>`).join('')}</div></div>`}
  </div></div>`;
}

// Small picture of the board: one rounded box per resource at its position.
function miniMap() {
  const V = vis().filter(n => n.x != null && n.y != null);
  if (!V.length) return '<div class="empty">The board is empty.</div>';
  const xs = V.map(n => n.x), ys = V.map(n => n.y), x0 = Math.min(...xs), y0b = Math.min(...ys);
  const w = Math.max(...xs) - x0 + 180, h = Math.max(...ys) - y0b + 60;
  const lines = [];
  for (const n of V) for (const m of refsOf(n)) if (m.x != null && !isJ(m)) lines.push(`<line x1="${n.x + 80}" y1="${n.y + 22}" x2="${m.x + 80}" y2="${m.y + 22}"/>`);
  for (const j of S.nodes.filter(isJ)) { const [A, B] = endsOf(j); for (const a of A) for (const b of B) if (a.x != null && b.x != null) lines.push(`<line x1="${a.x + 80}" y1="${a.y + 22}" x2="${b.x + 80}" y2="${b.y + 22}" stroke-dasharray="6 5"/>`); }
  const col = { net: '#2E90FA', cmp: '#F79009', ctr: '#12B76A', srv: '#9E77ED', sto: '#16B364', db: '#6172F3', msg: '#EAAA08', sec: '#F04438', mon: '#667085', ai: '#0BA5EC' };
  return `<svg class="mm" viewBox="${x0 - 20} ${y0b - 20} ${w + 40} ${h + 40}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Diagram preview"><g stroke="var(--mute)" stroke-opacity=".45" stroke-width="2">${lines.join('')}</g>${V.map(n => {
    const c = col[E(n)?.cat] || '#98A2B3';
    return `<g><rect x="${n.x}" y="${n.y}" width="160" height="44" rx="9" fill="var(--bg)" stroke="var(--line)" stroke-width="2"/><rect x="${n.x + 10}" y="${n.y + 11}" width="22" height="22" rx="6" fill="${c}" opacity=".85"/><rect x="${n.x + 42}" y="${n.y + 15}" width="${Math.min(100, 8 * n.name.length)}" height="7" rx="3" fill="var(--ink)" opacity=".55"/><rect x="${n.x + 42}" y="${n.y + 27}" width="60" height="5" rx="2.5" fill="var(--mute)" opacity=".4"/></g>`;
  }).join('')}</svg>`;
}

// ---------- events for the shell
document.addEventListener('click', e => {
  const b = e.target.closest('[data-sh]');
  if (!b) {
    if ($('helppop') && !e.target.closest('#helppop')) closeHelp();
    // leaving a project for the list: save first so nothing is lost
    const pg = e.target.closest('[data-page="projects"]');
    if (pg && CLOUD.on && isDirty()) { e.preventDefault(); e.stopPropagation(); saveProject('Saved before leaving').then(r => { if (r) { S.page = 'projects'; CLOUD.project = null; loadOrg().then(render); } }); }
    else if (pg && CLOUD.on && CLOUD.project) { CLOUD.project = null; try { sessionStorage.removeItem('bny_project'); } catch {} loadOrg().then(render); }
    return;
  }
  e.preventDefault(); e.stopPropagation();
  const a = b.dataset.sh;
  if (a === 'help') $('helppop') ? closeHelp() : showHelp();
  else if (a === 'help-close') closeHelp();
  else if (a === 'cmd') { if (S.page !== 'design') { S.page = 'design'; render(); } openCmd(); }
  else if (a === 'convert-open') openConvert();
  else if (a.startsWith('convert:')) doConvert(a.slice(8));
  else if (a === 'dlfile') saveBlob(new Blob([files()[S.file]], { type: 'text/plain' }), S.file.split('/').pop());
  else if (a === 'dlzip') saveBlob(zipFiles(files()), `${(S.proj.name || 'bunyaad').replace(/[^\w.-]+/g, '-')}-${S.env}.zip`);
}, true);

document.addEventListener('change', e => {
  if (e.target.id === 'envsel') { S.env = e.target.value; render(); }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeHelp(); });

// Settings: the cloud provider section, with the convert flow.
function pSettings() {
  pSettingsCore();
  const card = document.createElement('div');
  card.className = 'card'; card.style.marginBottom = '14px';
  card.innerHTML = `<div class="hd"><div><h2>Cloud provider</h2><small>This project is on <b>${CL[S.cloud].label}</b> in ${esc(S.region[S.cloud] || CL[S.cloud].def)}.</small></div>
    <button class="btn" data-sh="convert-open"${can('edit') ? '' : ' disabled'}>Convert to another cloud…</button></div>`;
  const page = $('main').querySelector('.page'), head = page?.querySelector('.ph');
  if (head) head.after(card);
}

function maybeHelp() {
  let seen = false; try { seen = !!localStorage.getItem('bny_help_seen'); } catch {}
  if (!seen && !$('helppop')) setTimeout(() => { if (S.page === 'design') showHelp(true); }, 400);
}

// ---------- in the cloud app these pages show real data instead of the demo's samples
function pChanges() {
  if (!CLOUD.on) return pChangesCore();
  const D = planDiff(), nc = nChanges(D), row = (sym, cls, n, what) => `<div class="li" style="grid-template-columns:24px minmax(0,1fr) auto"><b class="${cls}" style="text-align:center">${sym}</b><p><span class="mono">${esc(tf(n.type))}.${esc(n.name.replace(/-/g, '_'))}</span><small>${esc(E(n)?.label || '')}</small></p><small class="muted">${what}</small></div>`;
  $('main').innerHTML = `<div class="page">${pageHead('Changes', `What changed on the board since version ${CLOUD.version || 0}. Save to keep it, then open a pull request or run a plan.`,
    `<button class="btn" data-cl="save"${nc ? '' : ' disabled'}>Save as version ${(CLOUD.version || 0) + 1}</button><button class="btn pri" data-page="deploy">Pull request &amp; runs</button>`)}
   <div class="grid g4" style="margin-bottom:14px"><div class="card kpi"><div class="l">To add</div><div class="v dn">+${D.add.length}</div></div><div class="card kpi"><div class="l">To change</div><div class="v">~${D.upd.length}</div></div><div class="card kpi"><div class="l">To remove</div><div class="v up">−${D.del.length}</div></div><div class="card kpi"><div class="l">Checks</div><div class="v">${sevCount('high')}</div><div class="s">high-severity findings</div></div></div>
   <div class="card"><div class="hd"><div><h2>Changed resources</h2><small>${nc ? `${nc} unsaved change${nc > 1 ? 's' : ''}` : 'Everything on the board is saved.'}</small></div></div><div class="bd"><div class="list">
   ${D.add.map(n => row('+', 'dn', n, 'new')).join('')}${D.upd.map(n => row('~', '', n, 'settings changed')).join('')}${D.del.map(n => row('−', 'up', n, 'removed')).join('') || (nc ? '' : '<div class="empty">No changes since the last save.</div>')}
   </div></div></div></div>`;
}

function pDrift() {
  pDriftCore();
  if (!CLOUD.on) return;
  const page = $('main').querySelector('.page');
  page.querySelector('#scan')?.remove();
  page.querySelector('.banner.warn')?.remove();
  page.querySelector('.grid.g2')?.remove();            // the demo's sample scan
  if (CLOUD.project && !CLOUD.runsLoaded) { CLOUD.runsLoaded = true; loadRuns(); }
  const runs = (CLOUD.runs || []).filter(r => r.kind === 'drift');
  const card = document.createElement('div');
  card.className = 'card'; card.style.marginBottom = '14px';
  card.innerHTML = `<div class="hd"><div><h2>Drift checks</h2><small>A refresh-only plan (it applies nothing) compares the live cloud with your saved state. Schedule it per environment in Deploy.</small></div>
   <span>${(CLOUD.envs || []).map(e => `<button class="btn sm" data-cl="run" data-env="${esc(e.name)}" data-kind="drift">Check ${esc(e.name)}</button>`).join(' ')}</span></div>
   <div class="bd scrollx"><table class="tbl"><thead><tr><th>When</th><th>Environment</th><th>Result</th><th></th></tr></thead><tbody>
   ${runs.map(r => `<tr><td>${when(r.created_at)}</td><td>${esc(r.environment)}</td><td>${r.status === 'succeeded' ? (r.summary?.drift ? '<span class="pill h">Drift found</span>' : '<span class="pill g">No drift</span>') : `<span class="pill m">${esc(r.status.replace('_', ' '))}</span>`}</td><td><button class="btn sm" data-page="deploy">Logs</button></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No drift checks yet. Apply once, then check.</td></tr>'}
   </tbody></table></div>`;
  page.querySelector('.ph').after(card);
}

function pActivity() {
  if (!CLOUD.on) return pActivityCore();
  const admin = ['owner', 'admin'].includes(CLOUD.info?.role);
  if (admin && !CLOUD.audit) api('GET', orgUrl('/audit')).then(r => { CLOUD.audit = r.events; if (S.page === 'activity') render(); }).catch(() => { CLOUD.audit = []; });
  const pid = CLOUD.project?.id;
  const ev = (CLOUD.audit || []).filter(a => !pid || a.target_id === pid || a.meta?.project === pid || ['run', 'environment', 'variable'].includes(a.target_type));
  $('main').innerHTML = `<div class="page">${pageHead('Activity', 'Who changed what, and when. Recorded on the server; nobody can edit or delete it.', admin ? `<a class="btn" href="${orgUrl('/audit?format=csv')}">Export CSV</a>` : '')}
   <div class="card"><div class="bd scrollx">${admin ? `<table class="tbl"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead><tbody>
   ${ev.slice(0, 200).map(a => `<tr><td style="white-space:nowrap">${when(a.at)}</td><td>${esc(a.actor || a.actor_kind)}</td><td class="mono" style="font-size:13px">${esc(a.action)}</td><td class="muted">${esc(Object.entries(a.meta || {}).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ').slice(0, 140))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Nothing recorded yet.</td></tr>'}
   </tbody></table>` : '<div class="empty">Only owners and admins can see the activity log.</div>'}</div></div></div>`;
}
