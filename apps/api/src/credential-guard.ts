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
  ['a bearer token (JWT)', /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/],
  ['a PEM private key for a cloud API (OCI)', /-----BEGIN (RSA )?PRIVATE KEY-----[\s\S]{0,4000}?(oci|oracle|tenancy)/i],
];
const AZURE_SECRET = /^[A-Za-z0-9_.-]{3}\dQ~[A-Za-z0-9_.~-]{31,34}$/;

/** Provider arguments that pick credentials or an identity other than the one Bunyaad provides. */
const PROVIDER_AUTH: Record<string, string[]> = {
  aws: ['access_key', 'secret_key', 'token', 'profile', 'shared_credentials_file', 'shared_credentials_files', 'shared_config_files',
    'assume_role', 'assume_role_with_web_identity', 'sts_endpoint', 'ec2_metadata_service_endpoint'],
  azurerm: ['client_id', 'client_id_file_path', 'client_secret', 'client_secret_file_path', 'client_certificate', 'client_certificate_path',
    'client_certificate_password', 'oidc_token', 'oidc_token_file_path', 'oidc_request_token', 'oidc_request_url', 'use_cli', 'use_msi',
    'msi_endpoint', 'use_aks_workload_identity', 'auxiliary_tenant_ids', 'ado_pipeline_service_connection_id'],
  google: ['credentials', 'access_token', 'impersonate_service_account', 'impersonate_service_account_delegates', 'external_credentials'],
};
PROVIDER_AUTH.awscc = PROVIDER_AUTH.aws; PROVIDER_AUTH.azuread = PROVIDER_AUTH.azurerm; PROVIDER_AUTH.azapi = PROVIDER_AUTH.azurerm; PROVIDER_AUTH['google-beta'] = PROVIDER_AUTH.google;

/** Files that would act as credential or CLI configuration (HOME is not the workspace, but refuse them anyway). */
const CRED_FILES = /(^|\/)(\.aws|\.azure|\.config\/gcloud|\.terraform\.d|\.bunyaad|\.docker|\.oci)(\/|$)|(^|\/)(\.terraformrc|terraform\.rc|\.tofurc|application_default_credentials\.json|credentials\.json)$/i;

export function credentialVariable(name: string, value: string): string | null {
  const n = norm(name);
  if (CRED_NAMES.has(n) || CRED_NAME_RE.test(n)) return `variable "${name}" looks like a cloud credential`;
  for (const [what, re] of CRED_VALUES) if (re.test(value)) return `variable "${name}" holds ${what}`;
  if (AZURE_SECRET.test(value.trim())) return `variable "${name}" holds an Azure client secret`;
  return null;
}

export class HclScanError extends Error {}

/** Blank comments, string contents and heredocs with spaces (newlines kept), so every offset still matches the
 *  source and braces or names inside strings or comments cannot hide or fake a provider block. Template
 *  interpolations (`${ }`, `%{ }`) are scanned as expressions, with nested strings, braces and heredocs.
 *  Anything the scanner cannot close (a string, comment, heredoc or brace) throws: such a file would not parse
 *  for OpenTofu either, and an unparseable file must never be treated as clean. */
export function hclSkeleton(src: string): string {
  const out = src.split(''), n = src.length;
  const blank = (a: number, b: number) => { for (let k = a; k < b && k < n; k++) if (out[k] !== '\n') out[k] = ' '; };
  const fail = (what: string, at: number) => { throw new HclScanError(`${what} (line ${src.slice(0, at).split('\n').length})`); };
  // returns the index just past a heredoc starting at i (src[i..] = '<<'), or -1 if it is not one
  const heredoc = (i: number): number => {
    const m = /^<<-?([A-Za-z_][\w-]*)\r?\n/.exec(src.slice(i, i + 300));
    if (!m) return -1;
    let j = i + m[0].length; const end = new RegExp(`^\\s*${m[1]}\\s*\\r?$`);
    while (j < n) {
      const nl = src.indexOf('\n', j), line = src.slice(j, nl < 0 ? n : nl);
      if (end.test(line)) return j + line.length;
      // heredocs are templates: interpolations inside them are expressions (they may hold strings with braces)
      j = nl < 0 ? n : nl + 1;
    }
    return fail('unterminated heredoc', i);
  };
  // template body: from i (after the opening quote) to the closing quote; returns the index of the quote
  const template = (i: number, quote: string): number => {
    let j = i;
    while (j < n) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if ((c === '$' || c === '%') && src[j + 1] === c && src[j + 2] === '{') { j += 3; continue; }   // $${ and %%{ are literal
      if ((c === '$' || c === '%') && src[j + 1] === '{') { j = expr(j + 2, '}'); j++; continue; }
      if (c === quote) return j;
      if (c === '\n') fail('unterminated string', i);
      j++;
    }
    return fail('unterminated string', i);
  };
  // expression or body until the matching closer; returns the closer's index (or n at top level)
  const expr = (i: number, closer: string | null): number => {
    let j = i;
    while (j < n) {
      const c = src[j], d = src[j + 1];
      if (c === '#' || (c === '/' && d === '/')) { const e = src.indexOf('\n', j); const k = e < 0 ? n : e; blank(j, k); j = k; continue; }
      if (c === '/' && d === '*') { const e = src.indexOf('*/', j + 2); if (e < 0) fail('unterminated comment', j); blank(j, e + 2); j = e + 2; continue; }
      if (c === '<' && d === '<') { const k = heredoc(j); if (k > 0) { blank(j + 1, k); out[j] = '"'; j = k; continue; } }
      if (c === '"') { const k = template(j + 1, '"'); blank(j + 1, k); j = k + 1; continue; }
      if (c === '{' || c === '[' || c === '(') { const want = c === '{' ? '}' : c === '[' ? ']' : ')'; j = expr(j + 1, want) + 1; continue; }
      if (c === '}' || c === ']' || c === ')') { if (c === closer) return j; fail(`unbalanced "${c}"`, j); }
      j++;
    }
    if (closer) fail(`missing "${closer}"`, i);
    return n;
  };
  expr(0, null);
  return out.join('');
}

/** Provider blocks in HCL: [provider name, the block's top-level body (nested blocks' contents blanked),
 *  labels of `dynamic` blocks at its top level]. Labels may be quoted strings or bare identifiers. */
export function providerBlocks(src: string): [string, string, string[]][] {
  const sk = hclSkeleton(src), out: [string, string, string[]][] = [];
  const re = /(^|[\s}])provider\s*(?:"(\s*)"|([A-Za-z_][\w-]*))\s*\{/g; let m: RegExpExecArray | null;
  while ((m = re.exec(sk))) {
    let name: string;
    if (m[3] !== undefined) name = m[3];
    else { const q = m.index + m[0].indexOf('"'); name = src.slice(q + 1, q + 1 + m[2].length).trim(); }
    const body: string[] = []; let depth = 1, j = re.lastIndex;
    for (; j < sk.length && depth; j++) {
      const ch = sk[j], before = depth;
      if (ch === '{' || ch === '[' || ch === '(') depth++;
      else if (ch === '}' || ch === ']' || ch === ')') depth--;
      body.push(before === 1 || ch === '\n' ? ch : ' ');   // keep the top level, including a nested block's opening brace
    }
    const start = re.lastIndex, b = body.join('');
    const dyn: string[] = [];
    for (const dm of b.matchAll(/(^|[\s{])dynamic\s*(?:"(\s*)"|([A-Za-z_][\w-]*))\s*\{/g)) {
      if (dm[3] !== undefined) dyn.push(dm[3]);
      else { const q = start + dm.index! + dm[0].indexOf('"'); dyn.push(src.slice(q + 1, q + 1 + dm[2].length).trim()); }
    }
    out.push([name, b, dyn]);
  }
  return out;
}

function hclProviderProblems(path: string, src: string): string[] {
  let blocks: [string, string, string[]][];
  try { blocks = providerBlocks(src); } catch (e) { return [`${path}: could not be checked (${(e as Error).message})`]; }
  const out: string[] = [];
  for (const [name, body, dyn] of blocks) {
    const banned = PROVIDER_AUTH[name]; if (!banned) continue;
    for (const a of banned) {
      if (new RegExp(`(^|[\\s{])${a}\\s*(=|\\{)`, 'm').test(body) || dyn.includes(a)) out.push(`${path}: provider "${name}" sets "${a}"`);
    }
  }
  return out;
}

function jsonProviderProblems(path: string, src: string): string[] {
  let j: any; try { j = JSON.parse(src); } catch { return [`${path}: not valid JSON`]; }
  const out: string[] = [];
  const check = (name: string, block: any) => {
    const banned = PROVIDER_AUTH[name]; if (!banned || !block || typeof block !== 'object') return;
    for (const a of banned) if (a in block) out.push(`${path}: provider "${name}" sets "${a}"`);
    // JSON has no dynamic blocks for providers, but refuse one by name anyway
    if (block.dynamic && typeof block.dynamic === 'object') for (const a of banned) if (a in block.dynamic) out.push(`${path}: provider "${name}" sets "${a}"`);
  };
  const visit = (prov: any) => {
    if (Array.isArray(prov)) { prov.forEach(visit); return; }
    if (!prov || typeof prov !== 'object') return;
    for (const [name, v] of Object.entries(prov)) for (const block of (Array.isArray(v) ? v : [v])) check(name, block);
  };
  for (const root of Array.isArray(j) ? j : [j]) if (root && typeof root === 'object') visit(root.provider);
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
      for (const m of content.matchAll(/^\s*([A-Za-z_][\w-]*)\s*=\s*(.*)$/gm)) { const w = credentialVariable(m[1], m[2]); if (w) out.push(`${path}: ${w}`); }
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
    GCE_METADATA_HOST: '127.0.0.1:9', GCE_METADATA_IP: '127.0.0.1:9', NO_GCE_CHECK: 'True',
  };
}
