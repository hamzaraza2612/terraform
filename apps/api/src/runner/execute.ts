import { spawn } from 'node:child_process';
import { chownSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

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
}

export interface RunResult { ok: boolean; exitCode: number; summary: { add: number; change: number; destroy: number; drift?: boolean; error?: string }; plan?: Buffer }
export interface ExecOptions { mode: 'docker' | 'local'; image: string; tofuBin: string; workRoot: string; timeoutMin: number; network?: string }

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

function run(cmd: string, args: string[], env: Record<string, string>, cwd: string, log: (l: string) => void, timeoutMs: number, secrets: string[]): Promise<number> {
  return new Promise(res => {
    const p = spawn(cmd, args, { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { log('Run timed out; stopping.'); p.kill('SIGTERM'); setTimeout(() => p.kill('SIGKILL'), 10e3); }, timeoutMs);
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split('\n'); buf = lines.pop() ?? '';
      for (let l of lines) { for (const s of secrets) if (s) l = l.split(s).join('***'); log(l); }
    };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    p.on('error', e => { log(`Could not start ${cmd}: ${e.message}`); });
    p.on('close', code => { clearTimeout(timer); if (buf) log(buf); res(code ?? 1); });
  });
}

/** Execute a job; log() receives each output line (secrets masked). */
export async function execute(job: Job, o: ExecOptions, log: (line: string) => void): Promise<RunResult> {
  mkdirSync(o.workRoot, { recursive: true });
  const dir = prepare(job, o.workRoot);
  const inner = o.mode === 'docker' ? '/work' : dir;
  if (job.cloud_auth?.gcp_workload_provider && job.oidc) writeFileSync(join(dir, '.bunyaad/gcp.json'), gcpCredentialConfig(job, inner));
  const vars = Object.fromEntries(Object.entries(job.variables ?? {}).map(([k, x]) => [`TF_VAR_${k}`, x.value]));
  const env = { ...backendEnv(job), ...cloudEnv(job, inner), ...vars };
  const secrets = [job.backend.password, job.oidc?.token ?? '', ...Object.values(job.variables ?? {}).filter(x => x.sensitive && x.value.length >= 4).map(x => x.value)];
  const varFile = job.environment && job.files[`envs/${job.environment}.tfvars`] ? [`-var-file=envs/${job.environment}.tfvars`] : [];
  const deadline = Date.now() + o.timeoutMin * 60e3;
  if (o.mode === 'docker' && process.getuid?.() === 0) chownTree(dir, 1000, 1000);
  const tofu = (args: string[], lg: (l: string) => void = log) => {
    const left = Math.max(1000, deadline - Date.now());
    if (o.mode === 'local') return run(o.tofuBin, args, env, dir, lg, left, secrets);
    const d = ['run', '--rm', '-v', `${dir}:/work`, '-w', '/work', '--user', '1000:1000', '--cpus', '1', '--memory', '2g', '--pids-limit', '512',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', ...(o.network ? ['--network', o.network] : []),
      ...Object.keys(env).flatMap(k => ['-e', k]), '-e', 'HOME=/work', o.image, ...args];
    return run('docker', d, env, dir, lg, left, secrets);
  };
  const summary = { add: 0, change: 0, destroy: 0 } as RunResult['summary'];
  try {
    log(`$ tofu init`);
    let code = await tofu(['init', '-input=false']);
    if (code !== 0) return { ok: false, exitCode: code, summary: { ...summary, error: 'init failed' } };
    if (job.kind === 'drift') {
      log('$ tofu plan -refresh-only -detailed-exitcode');
      code = await tofu(['plan', '-refresh-only', '-input=false', '-detailed-exitcode', '-lock-timeout=60s', ...varFile]);
      summary.drift = code === 2;
      return { ok: code === 0 || code === 2, exitCode: code, summary };
    }
    if (job.phase === 'apply' && (job.kind === 'apply' || job.kind === 'destroy')) {
      // Apply exactly the approved plan file. Never plan again here.
      const bytes = Buffer.from(job.plan?.b64 ?? '', 'base64');
      if (!job.plan || createHash('sha256').update(bytes).digest('hex') !== job.plan.sha256) {
        log('The plan file does not match the approved plan. Nothing was applied.');
        return { ok: false, exitCode: 1, summary: { ...summary, error: 'plan hash mismatch' } };
      }
      writeFileSync(join(dir, 'bunyaad.plan'), bytes);
      if (o.mode === 'docker' && process.getuid?.() === 0) chownTree(dir, 1000, 1000);
      log(`$ tofu apply bunyaad.plan   (approved plan ${job.plan.sha256.slice(0, 12)})`);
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
    return { ok: true, exitCode: 0, summary, plan: readFileSync(join(dir, 'bunyaad.plan')) };
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

function chownTree(p: string, uid: number, gid: number) {
  chownSync(p, uid, gid);
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const f = join(p, e.name);
    if (e.isDirectory()) chownTree(f, uid, gid); else chownSync(f, uid, gid);
  }
}
