// ---------- guided "Create a server" (AWS) ----------
// Five short steps: the server, its system, its size, how to reach it, review. The result is a complete,
// working design on the board: network, internet access, firewall, SSH key, server and a fixed public IP.
// Nothing is left as a blank variable, so the plan runs as is.
const VMW_STEPS = ['Server', 'System', 'Size', 'Access', 'Review'];
let VMW = null;
const vmSupported = () => S.cloud === 'aws';

function vmWizard() {
  if (!vmSupported()) { toast('The guided server setup is available for AWS projects first. Other clouds are coming next.'); return; }
  if (typeof guard === 'function' && !guard('edit')) return;
  VMW = { step: 0, name: ofT('aws_instance').length ? `server-${ofT('aws_instance').length + 1}` : 'web-server', region: S.region.aws,
    os: 'ubuntu-24.04', size: 't3.micro', disk: 20, pub: true, from: '', web: false, key: '', script: '', nginx: false, err: '', done: null };
  openDlg('Create a server', '<div id="vmw"></div>');
  $('dlg').querySelector('.mbox').classList.add('wide');
  vmRender();
}

const vmPrice = (w, env) => (PRICE.aws_instance?.m?.[env === 'dev' && S.proj.rightsize ? 't3.micro' : w.size] ?? 0) + w.disk * 0.08 + (w.pub ? (PRICE.aws_eip?.f ?? 3.6) : 0);
const vmWin = w => w.os === 'windows-2022';
const vmPort = w => vmWin(w) ? 3389 : 22;
const vmKeyOk = k => /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]{40,}( .*)?$/.test(k.trim());
const vmCidrOk = c => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/(\d|[12]\d|3[0-2]))?$/.test(c.trim()) && c.trim().split('/')[0].split('.').every(x => +x <= 255);
const vmCidr = c => c.trim().includes('/') ? c.trim() : c.trim() + '/32';
const NGINX = '#!/bin/bash\n# Installs the nginx web server and starts it\nif command -v apt-get >/dev/null; then apt-get update -y && apt-get install -y nginx; else dnf install -y nginx; fi\nsystemctl enable --now nginx';

function vmCheck(w) {
  if (w.step === 0) {
    if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(w.name)) return 'Use 3 to 40 lower-case letters, digits or dashes, starting with a letter.';
    if (S.nodes.some(n => n.name === w.name)) return `Something on the board is already called ${w.name}. Pick another name.`;
  }
  if (w.step === 2 && !(w.disk >= (vmWin(w) ? 30 : 8) && w.disk <= 1000)) return `Disk size must be between ${vmWin(w) ? 30 : 8} and 1000 GB.`;
  if (w.step === 3) {
    if (w.pub && !vmCidrOk(w.from)) return 'Enter the IP address you will connect from, for example 203.0.113.10.';
    if (!vmKeyOk(w.key)) return 'Paste an SSH public key. It starts with ssh-ed25519 or ssh-rsa (never paste the private key).';
  }
  return '';
}

function vmStepHtml(w) {
  const reg = REG.aws.map(([k, l]) => `<option value="${k}"${k === w.region ? ' selected' : ''}>${esc(l)} · ${k}</option>`).join('');
  if (w.step === 0) return `
    <div class="field"><label for="vm-name">Server name</label><input class="inp" id="vm-name" value="${esc(w.name)}" maxlength="40" autocomplete="off">
      <small class="muted">Used for the server and everything created with it.</small></div>
    <div class="field"><label for="vm-region">Region</label><select class="inp" id="vm-region">${reg}</select>
      <small class="muted">Where the server runs. Pick the one closest to your users.</small></div>
    <div class="vm-note">Bunyaad will create everything this server needs to work: its own network, internet access, a firewall, your SSH key and a fixed public IP. You can change any of it on the board later.</div>`;
  if (w.step === 1) return `<p class="explain" style="margin:0 0 10px">The operating system installed on the server. The newest image is picked automatically when you deploy.</p>
    <div class="vm-grid">${Object.entries(AWS_OS).map(([k, v]) => `<label class="vm-c"><input type="radio" name="vm-os" value="${k}"${k === w.os ? ' checked' : ''}><span><b>${esc(v[0])}</b><small>${k === 'ubuntu-24.04' ? 'Recommended. Most guides use it.' : k === 'windows-2022' ? 'Remote Desktop instead of SSH. Licence included in the price by AWS.' : k === 'amazon-linux-2023' ? 'Made by AWS, tuned for EC2.' : `Log in as ${v[3]}`}</small></span></label>`).join('')}</div>`;
  if (w.step === 2) { const P = PRICE.aws_instance.m; return `<p class="explain" style="margin:0 0 10px">How much CPU and memory the server gets. You can change it later.</p>
    <div class="vm-grid">${Object.keys(SIZEL).map(k => `<label class="vm-c"><input type="radio" name="vm-size" value="${k}"${k === w.size ? ' checked' : ''}><span><b>${esc(SIZEL[k])}</b><small>${money(P[k] ?? 0)}/month${k === 't3.micro' ? ' · good for trying things out' : k === 't3.small' ? ' · small websites' : k === 't3.medium' ? ' · apps and small databases' : ''}</small></span></label>`).join('')}</div>
    ${S.proj.rightsize ? `<p class="vm-note" style="margin-top:10px">Staging and prod use this size. Dev uses the smallest size (${esc(Object.keys(SIZEL)[0])}) to save money; change that in Settings, "Right-size dev".</p>` : ''}
    <div class="field" style="margin-top:12px"><label for="vm-disk">Disk size (GB)</label><input class="inp" id="vm-disk" type="number" min="${vmWin(w) ? 30 : 8}" max="1000" value="${w.disk}" style="max-width:140px">
      <small class="muted">SSD (gp3), encrypted. ${money(w.disk * 0.08)}/month.</small></div>`; }
  if (w.step === 3) return `
    <div class="field"><span class="lbl">Reachable from the internet?</span>
      <div class="vm-grid two"><label class="vm-c"><input type="radio" name="vm-pub" value="1"${w.pub ? ' checked' : ''}><span><b>Yes, with a fixed public IP</b><small>You can log in and it can download updates. ${money(PRICE.aws_eip?.f ?? 3.6)}/month for the IP.</small></span></label>
      <label class="vm-c"><input type="radio" name="vm-pub" value="0"${w.pub ? '' : ' checked'}><span><b>No, private only</b><small>No internet in or out. Reach it from inside the network (VPN).</small></span></label></div></div>
    ${w.pub ? `<div class="field"><label for="vm-from">Allow ${vmWin(w) ? 'Remote Desktop' : 'SSH'} login from this IP</label>
      <div class="cl-inline" style="margin:0"><input class="inp mono" id="vm-from" value="${esc(w.from)}" placeholder="203.0.113.10" autocomplete="off"><button class="btn" type="button" data-vm="myip">Use my IP</button></div>
      <small class="muted">Only this address can try to log in (port ${vmPort(w)}). Everyone else is blocked.</small></div>
    <label class="vm-chk"><input type="checkbox" id="vm-web"${w.web ? ' checked' : ''}> It is a website: open HTTP and HTTPS (ports 80 and 443) to everyone</label>` : ''}
    <div class="field" style="margin-top:12px"><label for="vm-key">Your SSH public key</label>
      <textarea class="inp mono" id="vm-key" style="min-height:74px" placeholder="ssh-ed25519 AAAAC3Nza… you@laptop" spellcheck="false">${esc(w.key)}</textarea>
      <small class="muted">${vmWin(w) ? 'Windows uses it to give you the Administrator password.' : 'You log in with the matching private key, which never leaves your computer.'}</small>
      <details class="vm-help"><summary>I don't have one</summary><p>On your computer, open a terminal (on Windows: PowerShell) and run:</p><pre class="mono">ssh-keygen -t ed25519</pre><p>Press Enter for each question, then show the public key and paste it here:</p><pre class="mono">cat ~/.ssh/id_ed25519.pub</pre></details></div>
    ${vmWin(w) ? '' : `<label class="vm-chk"><input type="checkbox" id="vm-nginx"${w.nginx ? ' checked' : ''}> Install a web server (nginx) when it starts</label>
    <details class="vm-help"${w.script && !w.nginx ? ' open' : ''}><summary>Startup script (optional)</summary><textarea class="inp mono" id="vm-script" style="min-height:90px" placeholder="#!/bin/bash&#10;apt-get install -y git" spellcheck="false">${esc(w.nginx ? '' : w.script)}</textarea><small class="muted">Runs once, as root, the first time the server starts.</small></details>`}`;
  // review
  const os = AWS_OS[w.os], items = [
    ['Network', `${w.name}-network`, 'A private network (VPC) just for this server'],
    ['Subnet', `${w.name}-${w.pub ? 'public' : 'private'}`, 'The part of the network the server sits in'],
    ...(w.pub ? [['Internet gateway', `${w.name}-igw`, 'Connects the network to the internet']] : []),
    ['Route table', `${w.name}-${w.pub ? 'public' : 'private'}-rt`, w.pub ? 'Sends internet traffic through the gateway' : 'Keeps traffic inside the network'],
    ['Firewall', `${w.name}-firewall`, w.pub ? `${vmWin(w) ? 'Remote Desktop' : 'SSH'} only from ${vmCidr(w.from)}${w.web ? '; HTTP and HTTPS from everyone' : ''}` : 'Logins only from inside the network'],
    ['SSH key', `${w.name}-key`, 'Your public key, so only you can log in'],
    ['Server', w.name, `${os[0]}, ${SIZEL[w.size]}, ${w.disk} GB encrypted disk`],
    ...(w.pub ? [['Public IP', `${w.name}-ip`, 'A fixed address that stays the same after restarts']] : []),
  ];
  return `<div class="vm-sum"><div><small>Monthly estimate (prod)</small><b>${money(vmPrice(w))}</b><small>${S.proj.rightsize ? `dev ${money(vmPrice(w, 'dev'))} on the smallest size · ` : ''}list prices, ${esc(w.region)}; data transfer extra</small></div><div><small>Log in with</small><b class="mono" style="font-size:13px">${w.pub ? (vmWin(w) ? 'Remote Desktop' : `ssh ${os[3]}@&lt;public IP&gt;`) : 'VPN only'}</b><small>the IP is shown after the first deploy</small></div></div>
    <p class="explain" style="margin:12px 0 8px">These ${items.length} pieces are added to your board:</p>
    <div class="vm-list">${items.map(([k, nm, why]) => `<div><b>${esc(k)}</b><span class="mono">${esc(nm)}</span><small>${esc(why)}</small></div>`).join('')}</div>`;
}

function vmRender() {
  const w = VMW, box = $('vmw'); if (!box) return;
  if (w.done) {
    const os = AWS_OS[w.os];
    box.innerHTML = `<div class="mb"><div class="vm-ok"><b>${esc(w.name)} is on your board</b><p class="muted">Nothing is created in AWS yet. That happens when you deploy.</p></div>
      <ol class="vm-next"><li><b>Save</b> the design (Ctrl S).</li><li><b>Deploy</b>: open the ${CLOUD.on ? 'Deploy' : 'Changes'} tab, run a <b>plan</b> and check what will be created, then apply.</li>
      <li><b>Log in</b>: after the apply, the outputs show the public IP and ${w.pub ? (vmWin(w) ? 'how to connect with Remote Desktop' : `the command, for example <span class="mono">ssh ${os[3]}@203.0.113.25</span>`) : 'the private IP'}.</li></ol>
      <div class="vm-foot"><span></span><button class="btn pri" data-vm="close">Done</button></div></div>`;
    return;
  }
  box.innerHTML = `<div class="mb"><ol class="vm-steps">${VMW_STEPS.map((s, i) => `<li class="${i < w.step ? 'd' : i === w.step ? 'on' : ''}"><span>${i + 1}</span>${s}</li>`).join('')}</ol>
    <div class="vm-body">${vmStepHtml(w)}</div>${w.err ? `<p class="vm-err" role="alert">${esc(w.err)}</p>` : ''}
    <div class="vm-foot">${w.step ? '<button class="btn" data-vm="back">Back</button>' : '<button class="btn ghost" data-vm="close">Cancel</button>'}
      <span class="muted" style="font-size:12.5px">${money(vmPrice(w))}/month</span>
      <button class="btn pri" data-vm="next">${w.step === VMW_STEPS.length - 1 ? 'Create server' : 'Next'}</button></div></div>`;
  // focus the first field only when a new step opens; never while someone is typing (it would move their text)
  if (w.focused !== w.step) { w.focused = w.step; const f = box.querySelector('input:not([type=radio]):not([type=checkbox]),textarea'); if (f && w.step !== 4) f.focus(); }
}

function vmRead() {
  const w = VMW, v = id => $(id)?.value, c = id => $(id)?.checked, r = n => document.querySelector(`[name=${n}]:checked`)?.value;
  if ($('vm-name')) w.name = v('vm-name').trim().toLowerCase();
  if ($('vm-region')) w.region = v('vm-region');
  if (r('vm-os')) { w.os = r('vm-os'); if (vmWin(w) && w.disk < 30) w.disk = 30; }
  if (r('vm-size')) w.size = r('vm-size');
  if ($('vm-disk')) w.disk = Math.round(Number(v('vm-disk')) || 0);
  if (r('vm-pub')) w.pub = r('vm-pub') === '1';
  if ($('vm-from')) w.from = v('vm-from').trim();
  if ($('vm-web')) w.web = c('vm-web');
  if ($('vm-key')) w.key = v('vm-key').trim();
  if ($('vm-nginx')) w.nginx = c('vm-nginx');
  if ($('vm-script')) w.script = v('vm-script');
}

function vmBuild(w) {
  snap();
  const wasEmpty = !vis().length, pre = w.name, ref = (n, p, t) => setRef(n, A_(n, p), t, true);
  S.region.aws = w.region;
  const vpc = addNode('aws_vpc', { name: `${pre}-network` });
  const subnet = addNode('aws_subnet', { name: `${pre}-${w.pub ? 'public' : 'private'}` }); ref(subnet, 'vpc_id', vpc);
  subnet.v.availability_zone = `${w.region}a`;
  // every subnet gets its own route table; only a public one gets the route to the internet
  const rt = addNode('aws_route_table', { name: `${pre}-${w.pub ? 'public' : 'private'}-rt` }); ref(rt, 'vpc_id', vpc);
  if (!w.pub) { rt.v._private = true; subnet.v._private = true; }
  if (w.pub) { const igw = addNode('aws_internet_gateway', { name: `${pre}-igw` }); ref(igw, 'vpc_id', vpc); ref(rt, 'route.gateway_id', igw); }
  createJoin(IDX.aws.aws_route_table_association, subnet, rt);
  const port = vmPort(w);
  const sg = addNode('aws_security_group', { name: `${pre}-firewall`, v: { 'ingress.description': vmWin(w) ? 'Remote Desktop' : 'SSH', 'ingress.from_port': port, 'ingress.to_port': port,
    'ingress.cidr_blocks': w.pub ? vmCidr(w.from) : vpc.v.cidr_block, _web_ports: w.pub && w.web } });
  ref(sg, 'vpc_id', vpc);
  const key = addNode('aws_key_pair', { name: `${pre}-key`, v: { public_key: encJ('public_key', w.key) } });
  const script = vmWin(w) ? '' : (w.nginx ? NGINX : w.script);
  const vm = addNode('aws_instance', { name: pre, v: { _os: w.os, instance_type: w.size, 'root_block_device.volume_size': w.disk, user_data: encJ('user_data', script) } });
  ref(vm, 'subnet_id', subnet); vm.v.vpc_security_group_ids = [sg.id]; ref(vm, 'key_name', key);
  if (w.pub) { const ip = addNode('aws_eip', { name: `${pre}-ip` }); ref(ip, 'instance', vm); }
  prune();
  if (wasEmpty) autoLayout(); else placeNew();
  S.sel = vm.id; S.page = 'design';
  log(`Created server ${pre} with the guided setup`);
  return vm;
}

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-vm]'); if (!b) return;
  const act = b.dataset.vm, w = VMW;
  if (act === 'open') { vmWizard(); return; }
  if (!w) return;
  if (act === 'close') { VMW = null; closeDlg(); $('dlg').querySelector('.mbox')?.classList.remove('wide'); render(); return; }
  vmRead();
  if (act === 'back') { w.err = ''; w.step = Math.max(0, w.step - 1); vmRender(); return; }
  if (act === 'myip') {
    try { const r = await fetch('/api/my-ip', { cache: 'no-store' }); const j = r.ok ? await r.json() : null; if (j?.ip && vmCidrOk(j.ip)) { w.from = j.ip; w.err = ''; } else throw 0; }
    catch { w.err = 'Could not detect your IP here. Search "what is my IP" in your browser and type it in.'; }
    vmRender(); return;
  }
  if (act === 'next') {
    w.err = vmCheck(w); if (w.err) { vmRender(); return; }
    if (w.step < VMW_STEPS.length - 1) { w.step++; vmRender(); return; }
    vmBuild(w); w.done = true; render(); vmRender();
  }
});
document.addEventListener('change', e => { if (VMW && e.target.closest('#vmw') && e.target.matches('input[type=radio],input[type=checkbox]')) { vmRead(); vmRender(); } });
document.addEventListener('keydown', e => { if (VMW && e.key === 'Enter' && e.target.closest('#vmw') && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); document.querySelector('#vmw [data-vm=next]')?.click(); } });
