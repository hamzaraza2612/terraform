import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { calculateJwkThumbprint, exportJWK, importPKCS8, importSPKI, jwtVerify, SignJWT, type JWK } from 'jose';
import { config } from './config.js';

// One RSA key signs (1) OIDC tokens that customer clouds trust, and (2) short-lived state-backend tokens for runs.
let cache: { priv: CryptoKey | any; pub: any; jwk: JWK; kid: string } | undefined;

function pem(): string {
  if (config.oidcPrivateKey) return config.oidcPrivateKey.replace(/\\n/g, '\n');
  if (config.isProd) throw new Error('OIDC_PRIVATE_KEY is required in production');
  const file = config.runner.workRoot + '/dev-oidc-key.pem';
  if (!existsSync(file)) {
    mkdirSync(config.runner.workRoot, { recursive: true });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, { mode: 0o600 });
  }
  return readFileSync(file, 'utf8');
}

export async function keys() {
  if (cache) return cache;
  const p = pem();
  const priv = await importPKCS8(p, 'RS256');
  const spki = createPublicKey(p).export({ type: 'spki', format: 'pem' }) as string;
  const pub = await importSPKI(spki, 'RS256');
  const jwk = await exportJWK(pub);
  const kid = await calculateJwkThumbprint(jwk);
  cache = { priv, pub, jwk: { ...jwk, kid, alg: 'RS256', use: 'sig' }, kid };
  return cache;
}

/** OIDC identity token for one run, accepted by AWS STS, Azure AD and GCP workload identity. */
// Subject binds the token to org, project, environment and execution phase. Cloud trust policies match it
// exactly: the read-only role trusts ":phase:plan", the write role only ":phase:apply" (docs/CLOUD_IDENTITY.md).
export async function runIdentityToken(c: { orgSlug: string; project: string; env: string; kind: string; phase: 'plan' | 'apply'; runId: string; audience: string }) {
  const k = await keys();
  const sub = `org:${c.orgSlug}:project:${c.project}:env:${c.env}:phase:${c.phase}`;
  return new SignJWT({ run_id: c.runId, run_kind: c.kind, phase: c.phase, environment: c.env, project: c.project, org: c.orgSlug })
    .setProtectedHeader({ alg: 'RS256', kid: k.kid, typ: 'JWT' })
    .setIssuer(config.publicUrl).setSubject(sub).setAudience(c.audience)
    .setIssuedAt().setNotBefore('0s').setExpirationTime('1h').setJti(crypto.randomUUID())
    .sign(k.priv);
}

/** Token a run uses as the password for the OpenTofu HTTP state backend. Scoped to one org + environment. */
export async function stateToken(orgId: string, envId: string, runId: string, minutes: number) {
  const k = await keys();
  return new SignJWT({ org: orgId, env: envId }).setProtectedHeader({ alg: 'RS256', kid: k.kid })
    .setIssuer(config.publicUrl).setAudience('bunyaad-state').setSubject(`run:${runId}`)
    .setIssuedAt().setExpirationTime(`${minutes}m`).sign(k.priv);
}

export async function verifyStateToken(token: string): Promise<{ org: string; env: string; sub: string } | null> {
  try {
    const { payload } = await jwtVerify(token, (await keys()).pub, { issuer: config.publicUrl, audience: 'bunyaad-state' });
    return payload as any;
  } catch { return null; }
}

/** One-run credential for a managed runner task (ECS): it may fetch and report on exactly that run. */
export async function runnerToken(runId: string, minutes: number) {
  const k = await keys();
  return new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: k.kid }).setIssuer(config.publicUrl).setAudience('bunyaad-runner')
    .setSubject(runId).setIssuedAt().setExpirationTime(`${minutes}m`).sign(k.priv);
}
export async function verifyRunnerToken(token: string): Promise<string | null> {
  try { return (await jwtVerify(token, (await keys()).pub, { issuer: config.publicUrl, audience: 'bunyaad-runner' })).payload.sub ?? null; }
  catch { return null; }
}
