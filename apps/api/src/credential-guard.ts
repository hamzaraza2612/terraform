// Managed runs get cloud access only through Bunyaad's phase-bound OIDC identities: a read-only identity
// before approval, the write identity for the approved apply. This module refuses the ways a project could
// bring its own long-lived cloud credentials instead (and so write during plan, outside approval):
//   * environment variables (TF_VAR_*) whose name or value is a cloud credential
//   * provider blocks that set static keys, profiles, credential files, another identity or role chaining
//   * credential values or credential files committed in the project's files
// It cannot stop code that fetches a credential at run time (a provider or data source downloading one):
// customer code runs with internet access. That limit is documented in docs/CLOUD_IDENTITY.md.
// Self-hosted agent runs use the customer's own credentials and are not checked here.

export type Vars = Record<string, { value: string; sensitive: boolean }>;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Variable names that carry cloud credentials (normalized: lower case, no separators). */
const CRED_NAMES = new Set([
  'accesskey', 'accesskeyid', 'secretkey', 'secretaccesskey', 'sessiontoken', 'securitytoken',
  'awsaccesskey', 'awsaccesskeyid', 'awssecretkey', 'awssecretaccesskey', 'awssessiontoken', 'awsprofile', 'awscredentials',
  'clientsecret', 'armclientsecret', 'azureclientsecret', 'clientcertificate', 'clientcertificatepassword', 'armclientcertificate',
  'armclientcertificatepassword', 'azureclientcertificate',
  'credentials', 'googlecredentials', 'gcpcredentials', 'googleapplicationcredentials', 'credentialsjson', 'serviceaccountkey',
  'gcpserviceaccountkey', 'gcpsakey', 'sakey', 'googleaccesstoken', 'gcpaccesstoken',
  'dotoken', 'digitaloceantoken', 'digitaloceanaccesstoken', 'ociprivatekey', 'ocifingerprint', 'ociapikey',
]);
const CRED_NAME_RE = /^(aws|arm|azure|azurerm|google|gcp|gcloud|do|digitalocean|oci)(.*)(secret|accesskey|secretkey|token|credential|credentials|privatekey|password|certificate)$/;

/** Values that are cloud credentials whatever they are called. */
const CRED_VALUES: [string, RegExp][] = [
  ['an AWS access key', /\b(AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/],
  ['a Google service account key', /"type"\s*:\s*"service_account"|"private_key_id"\s*:/],
  ['a Google credential file', /"type"\s*:\s*"(authorized_user|external_account|impersonated_service_account)"/],
  ['a Google OAuth access token', /\bya29\.[\w-]{20,}/],
  ['a DigitalOcean token', /\bdo[po]_v1_[a-f0-9]{64}\b/],
];
const AZURE_SECRET = /^[A-Za-z0-9_.-]{3}\dQ~[A-Za-z0-9_.~-]{31,34}$/;

/** Provider arguments that pick credentials or an identity other than the one Bunyaad provides. */
const PROVIDER_AUTH: Record<string, string[]> = {
  aws: ['access_key', 'secret_key', 'token', 'profile', 'shared_credentials_file', 'shared_credentials_files', 'shared_config_files',
    'assume_role', 'assume_role_with_web_identity', 'sts_endpoint', 'ec2_metadata_service_endpoint'],
  azurerm: ['client_id', 'client_id_file_path', 'client_secret', 'client_secret_file_path', 'client_certificate', 'client_certificate_path',
    'client_certificate_password', 'oidc_token', 'oidc_token_file_path', 'oidc_request_token', 'oidc_request_url', 'use_cli', 'use_msi',
    'msi_endpoint', 'use_aks_workload_identity', 'auxiliary_tenant_ids', 'ado_pipeline_service_connection_id'],
  google: ['credentials', 'access_token', 'impersonate_service_account', 'impersonate_service_account_delegates'],
};
PROVIDER_AUTH.azuread = PROVIDER_AUTH.azurerm; PROVIDER_AUTH.azapi = PROVIDER_AUTH.azurerm; PROVIDER_AUTH['google-beta'] = PROVIDER_AUTH.google;

/** Files that would act as credential or CLI configuration (HOME is not the workspace, but refuse them anyway). */
const CRED_FILES = /(^|\/)(\.aws|\.azure|\.config\/gcloud|\.terraform\.d|\.bunyaad|\.docker|\.oci)(\/|$)|(^|\/)(\.terraformrc|terraform\.rc|\.tofurc|application_default_credentials\.json|credentials\.json)$/i;

export function credentialVariable(name: string, value: string): string | null {
  const n = norm(name);
  if (CRED_NAMES.has(n) || CRED_NAME_RE.test(n)) return `variable "${name}" looks like a cloud credential`;
  for (const [what, re] of CRED_VALUES) if (re.test(value)) return `variable "${name}" holds ${what}`;
  if (AZURE_SECRET.test(value.trim())) return `variable "${name}" holds an Azure client secret`;
  return null;
}

/** Blank comments, string contents and heredocs with spaces (newlines kept), so every offset still matches
 *  the source and braces or names inside strings or comments cannot hide or fake a provider block. */
export function hclSkeleton(src: string): string {
  const out = src.split('');
  const blank = (a: number, b: number) => { for (let k = a; k < b && k < out.length; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0; const n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '#' || (c === '/' && d === '/')) { const e = src.indexOf('\n', i); const j = e < 0 ? n : e; blank(i, j); i = j; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const j = e < 0 ? n : e + 2; blank(i, j); i = j; continue; }
    if (c === '<' && d === '<') {
      const m = /^<<-?\s*([A-Za-z_][\w-]*)[^\n]*\n/.exec(src.slice(i));
      if (m) {
        let j = i + m[0].length; const end = new RegExp(`^\\s*${m[1]}\\s*$`);
        while (j < n) { const nl = src.indexOf('\n', j); const line = src.slice(j, nl < 0 ? n : nl); j = nl < 0 ? n : nl + 1; if (end.test(line)) break; }
        blank(i, j); out[i] = '"'; i = j; continue;
      }
    }
    if (c === '"') {
      let j = i + 1, depth = 0;      // ${ ... } interpolation may itself contain strings and braces
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') { depth++; j += 2; continue; }
        if (depth && src[j] === '}') { depth--; j++; continue; }
        if (!depth && src[j] === '"') break;
        j++;
      }
      blank(i + 1, j); i = j + 1; continue;
    }
    i++;
  }
  return out.join('');
}

/** Provider blocks in HCL: [provider name, the block's top-level body (nested blocks' contents blanked)]. */
export function providerBlocks(src: string): [string, string][] {
  const sk = hclSkeleton(src), out: [string, string][] = [];
  const re = /(^|[\s}])provider\s*"(\s*)"\s*\{/g; let m: RegExpExecArray | null;
  while ((m = re.exec(sk))) {
    const q = m.index + m[0].indexOf('"');
    const name = src.slice(q + 1, q + 1 + m[2].length).trim();
    const body: string[] = []; let depth = 1, j = re.lastIndex;
    for (; j < sk.length && depth; j++) {
      const ch = sk[j], before = depth;
      if (ch === '{' || ch === '[' || ch === '(') depth++;
      else if (ch === '}' || ch === ']' || ch === ')') depth--;
      body.push(before === 1 || ch === '\n' ? ch : ' ');   // keep the top level, including a nested block's opening brace
    }
    out.push([name, body.join('')]);
  }
  return out;
}

function hclProviderProblems(path: string, src: string): string[] {
  const out: string[] = [];
  for (const [name, body] of providerBlocks(src)) {
    const banned = PROVIDER_AUTH[name]; if (!banned) continue;
    for (const a of banned) {
      if (new RegExp(`(^|[\\s{])${a}\\s*(=|\\{)`, 'm').test(body)) out.push(`${path}: provider "${name}" sets "${a}"`);
    }
  }
  // dynamic blocks or for_each tricks cannot add provider arguments; but a provider body can only be HCL here
  return out;
}

function jsonProviderProblems(path: string, src: string): string[] {
  let j: any; try { j = JSON.parse(src); } catch { return [`${path}: not valid JSON`]; }
  const out: string[] = [];
  const prov = j?.provider; if (!prov || typeof prov !== 'object') return out;
  for (const [name, v] of Object.entries(prov)) {
    const banned = PROVIDER_AUTH[name]; if (!banned) continue;
    for (const block of (Array.isArray(v) ? v : [v])) for (const a of banned) if (block && typeof block === 'object' && a in block) out.push(`${path}: provider "${name}" sets "${a}"`);
  }
  return out;
}

/** Every reason a managed run must not start with these files and variables. Empty when it may. */
export function credentialProblems(files: Record<string, string>, vars: Vars = {}): string[] {
  const out: string[] = [];
  for (const [name, x] of Object.entries(vars)) { const w = credentialVariable(name, x.value ?? ''); if (w) out.push(w); }
  for (const [path, content] of Object.entries(files ?? {})) {
    if (CRED_FILES.test(path)) { out.push(`${path}: credential or CLI configuration files are not allowed`); continue; }
    for (const [what, re] of CRED_VALUES) if (re.test(content)) out.push(`${path}: contains ${what}`);
    if (/\.tf$/.test(path)) out.push(...hclProviderProblems(path, content));
    if (/\.tf\.json$/.test(path)) out.push(...jsonProviderProblems(path, content));
    if (/\.tfvars$/.test(path)) {
      for (const m of content.matchAll(/^\s*([A-Za-z_][\w-]*)\s*=\s*"([^"\n]*)"/gm)) { const w = credentialVariable(m[1], m[2]); if (w) out.push(`${path}: ${w}`); }
    }
    if (/\.tfvars\.json$/.test(path)) {
      try { for (const [k, v] of Object.entries(JSON.parse(content))) { const w = credentialVariable(k, typeof v === 'string' ? v : JSON.stringify(v)); if (w) out.push(`${path}: ${w}`); } }
      catch { out.push(`${path}: not valid JSON`); }
    }
  }
  return [...new Set(out)];
}

/** Environment for every managed OpenTofu process: no shared credential files, no CLI logins, no instance
 *  metadata. Provider arguments that would override these are refused by credentialProblems(). */
export function noAmbientCredentials(home: string): Record<string, string> {
  return {
    HOME: home,
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_CONFIG_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
    ARM_USE_CLI: 'false', ARM_USE_MSI: 'false', AZURE_CONFIG_DIR: `${home}/.azure-empty`,
    CLOUDSDK_CONFIG: `${home}/.gcloud-empty`, TF_CLI_CONFIG_FILE: '/dev/null',
  };
}
