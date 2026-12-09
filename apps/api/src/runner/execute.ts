import { spawn } from 'node:child_process';
import { chmodSync, chownSync, closeSync, constants as FS, fstatSync, lchownSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { noAmbientCredentials, credentialProblems } from '../credential-guard.js';

// Runs OpenTofu for one job in a fresh directory, in a container (managed) or on the host (agent/dev).
// The job carries everything: files, state-backend credentials, and cloud identity (OIDC token).

export interface Job {
  run_id: string;
  kind: 'plan' | 'apply' | 'drift' | 'destroy';
  cloud: string;
  files: Record<string, string>;
  backend: { address: string; password: string };
  oidc?: { token: string; audience: string };
  cloud_auth: Record<string, string>;
  environment?: string;
  variables?: Record<string, { value: string; sensitive: boolean }>;
  phase?: 'plan' | 'apply';             // apply/destroy runs: 'plan' saves a plan for review, 'apply' applies it
  plan?: { b64: string; sha256: string };  // apply phase only: the exact plan that was approved
  managed?: boolean;                    // Bunyaad's runners: cloud access only through the phase-bound OIDC identity
}

export interface RunResult { ok: boolean; exitCode: number; summary: { add: number; change: number; destroy: number; drift?: boolean; error?: string }; plan?: Buffer }
// runAs: run OpenTofu (and so every provider and provisioner) as this user, not as the calling process.
// The job-container agent runs as root with only CHOWN/SETUID/SETGID/KILL and keeps the run token to
// itself; customer code runs as uid 1000 and can neither read the agent's memory or /proc entries nor
// signal it. reapAll: after every OpenTofu command, kill every other process in the container, so no
// customer process outlives the command (set only inside a disposable job container).
export interface ExecOptions { mode: 'docker' | 'local'; image: string; tofuBin: string; workRoot: string; timeoutMin: number; network?: string;
  runAs?: { uid: number; gid: number }; reapAll?: boolean; tainted?: boolean }
export const MAX_PLAN_FILE = 25 * 1024 * 1024;

/** Read a file the customer's process wrote. Call only after waitForNoProcesses(): nothing of theirs runs.
 *  Opened with O_NOFOLLOW|O_NONBLOCK (no symlinks, no FIFO hangs); every check is made on the open descriptor. */
export function readCustomerFile(path: string, max: number, ownerUid?: number): Buffer {
  let fd: number;
  try { fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); }
  catch (e: any) { throw new Error(e.code === 'ELOOP' ? 'plan file is a symbolic link' : `plan file cannot be opened (${e.code})`); }
  try {
    const f = fstatSync(fd);
    if (!f.isFile()) throw new Error('plan file is not a regular file');
    if (f.nlink !== 1) throw new Error('plan file has extra hard links');
    if (ownerUid !== undefined && f.uid !== ownerUid) throw new Error('plan file has an unexpected owner');
    if (f.size > max) throw new Error('plan file too large');
    const buf = Buffer.alloc(f.size); let off = 0;
    while (off < f.size) { const n = readSync(fd, buf, off, f.size - off, off); if (n <= 0) break; off += n; }
    if (off !== f.size) throw new Error('plan file changed while reading');
    return buf;
  } finally { closeSync(fd); }
}

/** After `tofu init`, a managed run's workspace also holds downloaded modules (.terraform/modules), which may
 *  configure providers. Check them, and the project's own files, before plan. The agent may not list the
 *  workspace itself (it is the customer's, mode 0711, and the agent has no DAC override), so it walks only
 *  .terraform/modules, which init creates. Fail closed: symbolic links, unreadable entries, too many files or
 *  bytes are problems too. Customer processes are gone when this runs (no customer code runs during init). */
export function scanWorkspace(dir: string, ownerUid?: number, projectFiles: Record<string, string> = {}): string[] {
  const files: Record<string, string> = { ...projectFiles }, problems: string[] = [];
  let count = 0, bytes = 0;
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel))) {
      const r = `${rel}/${name}`;
      const st = lstatSync(join(dir, r));
      if (st.isSymbolicLink()) { problems.push(`${r}: symbolic links are not allowed in managed runs`); continue; }
      if (st.isDirectory()) { walk(r); continue; }
      if (!/\.(tf|tf\.json|tfvars|tfvars\.json)$/.test(name)) continue;
      if (++count > 5000 || (bytes += st.size) > 50 * 1024 * 1024) { problems.push('too many or too large module files to check'); return; }
      try { files[r] = readCustomerFile(join(dir, r), 5 * 1024 * 1024, ownerUid).toString('utf8'); }
      catch (e) { problems.push(`${r}: could not be checked (${(e as Error).message.replace('plan file', 'file')})`); }
    }
  };
  try {
    const mods = join(dir, '.terraform/modules');
    const st = (() => { try { return lstatSync(mods); } catch { return null; } })();
    if (st?.isSymbolicLink()) problems.push('.terraform/modules: symbolic links are not allowed in managed runs');
    else if (st?.isDirectory()) walk('.terraform/modules');
  } catch (e) { problems.push(`downloaded modules could not be checked (${(e as Error).message})`); }
  return [...problems, ...credentialProblems(files)];
}

/** Processes still owned by uid (alive or zombie), from /proc. */
export function processesOf(uid: number): number[] {
  const out: number[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try { const m = readFileSync(`/proc/${d}/status`, 'utf8').match(/^Uid:\s+(\d+)/m); if (m && Number(m[1]) === uid) out.push(Number(d)); } catch { /* gone */ }
  }
  return out;
}

/** Kill everything of uid and wait until /proc shows none of its processes (tini reaps zombies). */
export async function waitForNoProcesses(uid: number, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    reapAll();
    if (!processesOf(uid).length) return true;
    if (Date.now() > end) return false;
    await new Promise(r => setTimeout(r, 50));
  }
}

const SAFE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]+$/;

export function cloudEnv(job: Job, dirInContainer: string): Record<string, string> {
  const a = job.cloud_auth ?? {};
  const env: Record<string, string> = {};
  if (!job.oidc) return env;
  const tokenFile = `${dirInContainer}/.bunyaad/oidc-token`;
  if (a.aws_role_arn) Object.assign(env, { AWS_ROLE_ARN: a.aws_role_arn, AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile, AWS_ROLE_SESSION_NAME: `bunyaad-${job.run_id.slice(0, 8)}` });
  if (a.azure_client_id) Object.assign(env, { ARM_USE_OIDC: 'true', ARM_OIDC_TOKEN_FILE_PATH: tokenFile, ARM_CLIENT_ID: a.azure_client_id,
    ARM_TENANT_ID: a.azure_tenant_id ?? '', ARM_SUBSCRIPTION_ID: a.azure_subscription_id ?? '' });
  if (a.gcp_workload_provider) Object.assign(env, { GOOGLE_APPLICATION_CREDENTIALS: `${dirInContainer}/.bunyaad/gcp.json` });
  return env;
}

function gcpCredentialConfig(job: Job, dir: string) {
  const a = job.cloud_auth;
  return JSON.stringify({
    type: 'external_account', audience: `//iam.googleapis.com/${a.gcp_workload_provider}`,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'https://sts.googleapis.com/v1/token',
    credential_source: { file: `${dir}/.bunyaad/oidc-token` },
    ...(a.gcp_service_account ? { service_account_impersonation_url:
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${a.gcp_service_account}:generateAccessToken` } : {}),
  });
}

/** Prepare the working directory. Returns its host path. */
export function prepare(job: Job, root: string): string {
  const dir = resolve(root, job.run_id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, '.bunyaad'), { recursive: true, mode: 0o700 });
  for (const [p, content] of Object.entries(job.files)) {
    if (!SAFE.test(p)) throw new Error(`Refusing unsafe file path: ${p}`);
    if (p === '.bunyaad' || p.startsWith('.bunyaad/')) throw new Error(`Refusing a file in Bunyaad's own directory: ${p}`);
    const full = resolve(dir, p);
    if (!full.startsWith(dir + '/')) throw new Error(`Refusing file outside the run directory: ${p}`);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  // Override any backend in the generated code with Bunyaad's encrypted state backend.
  writeFileSync(join(dir, 'zz_bunyaad_override.tf'), 'terraform {\n  backend "http" {}\n}\n');
  if (job.oidc) writeFileSync(join(dir, '.bunyaad/oidc-token'), job.oidc.token, { mode: 0o600 });
  return dir;
}

function backendEnv(job: Job): Record<string, string> {
  return {
    TF_HTTP_ADDRESS: job.backend.address, TF_HTTP_LOCK_ADDRESS: `${job.backend.address}/lock`, TF_HTTP_UNLOCK_ADDRESS: `${job.backend.address}/lock`,
    TF_HTTP_LOCK_METHOD: 'POST', TF_HTTP_UNLOCK_METHOD: 'DELETE', TF_HTTP_USERNAME: 'run', TF_HTTP_PASSWORD: job.backend.password,
    TF_IN_AUTOMATION: '1', TF_INPUT: '0', TF_CLI_ARGS: '-no-color',
  };
}

function run(cmd: string, args: string[], env: Record<string, string>, cwd: string, log: (l: string) => void, timeoutMs: number, secrets: string[], o?: ExecOptions): Promise<number> {
  return new Promise(res => {
    if (o?.tainted) { log('Not started: the run was stopped for safety.'); return res(1); }
    const p = spawn(cmd, args, { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, ...(o?.runAs ? { uid: o.runAs.uid, gid: o.runAs.gid } : {}) });
    const killGroup = (sig: NodeJS.Signals) => { try { process.kill(-p.pid!, sig); } catch { /* gone */ } };
    const timer = setTimeout(() => { log('Run timed out; stopping.'); killGroup('SIGTERM'); setTimeout(() => killGroup('SIGKILL'), 10e3); }, timeoutMs);
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split('\n'); buf = lines.pop() ?? '';
      for (let l of lines) { for (const s of secrets) if (s) l = l.split(s).join('***'); log(l); }
    };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    p.on('error', e => { log(`Could not start ${cmd}: ${e.message}`); });
    p.on('close', async code => {
      clearTimeout(timer); if (buf) log(buf); killGroup('SIGKILL');
      if (o?.reapAll && o.runAs && !(await waitForNoProcesses(o.runAs.uid))) {
        log('Customer processes could not be stopped; the run is stopped for safety.'); o.tainted = true; return res(1);
      }
      res(code ?? 1);
    });
  });
}

/** Execute a job; log() receives each output line (secrets masked). */
export async function execute(job: Job, o: ExecOptions, log: (line: string) => void): Promise<RunResult> {
  mkdirSync(o.workRoot, { recursive: true });
  const dir = prepare(job, o.workRoot);
  const inner = o.mode === 'docker' ? '/work' : dir;
  if (job.cloud_auth?.gcp_workload_provider && job.oidc) writeFileSync(join(dir, '.bunyaad/gcp.json'), gcpCredentialConfig(job, inner));
  const vars = Object.fromEntries(Object.entries(job.variables ?? {}).map(([k, x]) => [`TF_VAR_${k}`, x.value]));
  // Managed runs: HOME is an empty directory outside the workspace, and SDK credential files, CLI logins and
  // instance metadata are switched off, so the only cloud identity is the one in cloudEnv().
  // (.bunyaad is Bunyaad's own: project files may not use it, and it is emptied here first.)
  let home: string | null = null;
  if (job.managed) {
    home = `${inner}/.bunyaad/home`;
    rmSync(join(dir, '.bunyaad/home'), { recursive: true, force: true }); mkdirSync(join(dir, '.bunyaad/home'), { mode: 0o700 });
  }
  const env = { ...backendEnv(job), ...vars, ...(home ? noAmbientCredentials(home) : {}), ...cloudEnv(job, inner) };
  const secrets = [job.backend.password, job.oidc?.token ?? '', ...Object.values(job.variables ?? {}).filter(x => x.sensitive && x.value.length >= 4).map(x => x.value)];
  const varFile = job.environment && job.files[`envs/${job.environment}.tfvars`] ? [`-var-file=envs/${job.environment}.tfvars`] : [];
  const deadline = Date.now() + o.timeoutMin * 60e3;
  // Apply phase: check the approved plan's hash and put it in place while the agent still owns the workspace.
  let planOk = true;
  if (job.phase === 'apply' && (job.kind === 'apply' || job.kind === 'destroy')) {
    const bytes = Buffer.from(job.plan?.b64 ?? '', 'base64');
    planOk = Boolean(job.plan) && createHash('sha256').update(bytes).digest('hex') === job.plan!.sha256;
    if (planOk) writeFileSync(join(dir, 'bunyaad.plan'), bytes);
  }
  // libuv changes directory before it changes user, so the agent (no DAC_OVERRIDE) needs search access
  if (o.runAs) chmodSync(dir, 0o711);
  if ((o.mode === 'docker' && process.getuid?.() === 0) || o.runAs) chownTree(dir, o.runAs?.uid ?? 1000, o.runAs?.gid ?? 1000);
  const tofu = (args: string[], lg: (l: string) => void = log) => {
    const left = Math.max(1000, deadline - Date.now());
    if (o.mode === 'local') return run(o.tofuBin, args, env, dir, lg, left, secrets, o);
    const d = ['run', '--rm', '-v', `${dir}:/work`, '-w', '/work', '--user', '1000:1000', '--cpus', '1', '--memory', '2g', '--pids-limit', '512',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', ...(o.network ? ['--network', o.network] : []),
      ...Object.keys(env).flatMap(k => ['-e', k]), ...('HOME' in env ? [] : ['-e', 'HOME=/work']), o.image, ...args];
    return run('docker', d, env, dir, lg, left, secrets);
  };
  const summary = { add: 0, change: 0, destroy: 0 } as RunResult['summary'];
  try {
    log(`$ tofu init`);
    let code = await tofu(['init', '-input=false']);
    if (code !== 0) return { ok: false, exitCode: code, summary: { ...summary, error: 'init failed' } };
    if (job.managed) {
      const bad = o.tainted ? ['the run was stopped'] : scanWorkspace(dir, o.runAs?.uid, job.files ?? {});
      if (bad.length) {
        for (const b of bad.slice(0, 20)) log(`Refused: ${b}`);
        log('Managed runs use only Bunyaad\'s short-lived cloud identity: modules and files may not configure other credentials.');
        return { ok: false, exitCode: 1, summary: { ...summary, error: 'refused: configuration brings its own cloud credentials' } };
      }
    }
    if (job.kind === 'drift') {
      log('$ tofu plan -refresh-only -detailed-exitcode');
      code = await tofu(['plan', '-refresh-only', '-input=false', '-detailed-exitcode', '-lock-timeout=60s', ...varFile]);
      summary.drift = code === 2;
      return { ok: code === 0 || code === 2, exitCode: code, summary };
    }
    if (job.phase === 'apply' && (job.kind === 'apply' || job.kind === 'destroy')) {
      // Apply exactly the approved plan file (hash checked above). Never plan again here.
      if (!planOk) {
        log('The plan file does not match the approved plan. Nothing was applied.');
        return { ok: false, exitCode: 1, summary: { ...summary, error: 'plan hash mismatch' } };
      }
      log(`$ tofu apply bunyaad.plan   (approved plan ${job.plan!.sha256.slice(0, 12)})`);
      code = await tofu(['apply', '-input=false', '-lock-timeout=60s', 'bunyaad.plan']);
      return { ok: code === 0, exitCode: code, summary: code === 0 ? summary : { ...summary, error: 'apply failed' } };
    }
    const planArgs = ['plan', '-input=false', '-out=bunyaad.plan', '-detailed-exitcode', '-lock-timeout=60s', ...varFile, ...(job.kind === 'destroy' ? ['-destroy'] : [])];
    log(`$ tofu ${planArgs.join(' ')}`);
    code = await tofu(planArgs);
    if (code !== 0 && code !== 2) return { ok: false, exitCode: code, summary: { ...summary, error: 'plan failed' } };
    let json = '';
    await tofu(['show', '-json', 'bunyaad.plan'], l => { json += l; });
    try {
      for (const rc of JSON.parse(json).resource_changes ?? []) {
        const a: string[] = rc.change?.actions ?? [];
        if (a.includes('create')) summary.add++;
        if (a.includes('update')) summary.change++;
        if (a.includes('delete')) summary.destroy++;
      }
    } catch { /* summary stays at zero if show output was not captured */ }
    log(`Plan: ${summary.add} to add, ${summary.change} to change, ${summary.destroy} to destroy.`);
    if (job.kind === 'plan') return { ok: true, exitCode: 0, summary };
    // apply/destroy, plan phase: hand the saved plan back for review. Nothing is applied in this phase.
    log('Plan saved for review. Nothing is applied until this exact plan is approved.');
    if (o.tainted) return { ok: false, exitCode: 1, summary: { ...summary, error: 'customer processes survived' } };
    return { ok: true, exitCode: 0, summary, plan: readCustomerFile(join(dir, 'bunyaad.plan'), MAX_PLAN_FILE, o.runAs?.uid) };
  } finally {
    try { if (existsSync(dir)) { if (!(o.runAs && o.tainted)) { if (o.runAs && process.getuid?.() === 0) chownTree(dir, 0, 0); rmSync(dir, { recursive: true, force: true }); } } }
    catch { /* customer code may have locked files down; the job container and its tmpfs are discarded anyway */ }
  }
}

// Without CAP_DAC_OVERRIDE root can only list directories it may read: when handing a tree to the customer
// user, change children first and the directory last; when taking it back, the directory first.
function chownTree(p: string, uid: number, gid: number) {
  if (uid === 0) lchownSync(p, uid, gid);
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const f = join(p, e.name);
    if (e.isDirectory()) chownTree(f, uid, gid); else lchownSync(f, uid, gid);
  }
  if (uid !== 0) lchownSync(p, uid, gid);
}

/** Kill every process in this container except PID 1 and ourselves (Linux kill(-1)). Job containers only. */
export function reapAll() { try { process.kill(-1, 'SIGKILL'); } catch { /* nothing left */ } }
