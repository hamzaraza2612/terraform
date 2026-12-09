// All settings come from environment variables so the same image runs locally and on AWS.
const env = process.env;

function need(name: string, fallback?: string): string {
  const v = env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing required setting ${name}`);
  return v;
}

const isProd = env.NODE_ENV === 'production';

// On AWS the database password comes from Secrets Manager as separate values; build the URLs here.
function dbUrl(user: string | undefined, pass: string | undefined): string | undefined {
  if (!env.DB_HOST || !user || !pass) return undefined;
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${env.DB_HOST}:${env.DB_PORT ?? 5432}/${env.DB_NAME ?? 'bunyaad'}`;
}
if (!env.DATABASE_URL) env.DATABASE_URL = dbUrl(env.DB_USER, env.DB_PASSWORD);
if (!env.APP_DATABASE_URL) env.APP_DATABASE_URL = dbUrl('bunyaad_app', env.APP_DB_PASSWORD);

export const config = {
  isProd,
  port: Number(env.PORT ?? 8080),
  publicUrl: need('PUBLIC_URL', 'http://localhost:8080').replace(/\/$/, ''),
  // Owner connection: runs migrations and the few cross-tenant functions.
  databaseUrl: need('DATABASE_URL', 'postgres://postgres@localhost:5432/bunyaad'),
  // App connection: role bunyaad_app, always subject to row-level security.
  appDatabaseUrl: need('APP_DATABASE_URL', env.DATABASE_URL ?? 'postgres://bunyaad_app:bunyaad_app@localhost:5432/bunyaad'),
  appDbPassword: env.APP_DB_PASSWORD ?? (isProd ? undefined : 'bunyaad_app'),
  // 32+ random bytes, base64. Every org's data key is derived from it; rotate with MASTER_KEY_OLD.
  masterKey: need('MASTER_KEY', isProd ? undefined : 'ZGV2LW9ubHktbWFzdGVyLWtleS1jaGFuZ2UtbWUtMTIzNDU2Nzg='),
  masterKeyOld: env.MASTER_KEY_OLD,
  // RSA private key (PEM) used to sign OIDC tokens for runs. Generated on first start in dev.
  oidcPrivateKey: env.OIDC_PRIVATE_KEY,
  sessionDays: Number(env.SESSION_DAYS ?? 14),
  // TLS to the database: path to the CA bundle (RDS: global-bundle.pem). Unset = no TLS (local Postgres).
  dbSslCa: env.DB_SSL_CA,
  webDir: env.WEB_DIR ?? new URL('../../../', import.meta.url).pathname,
  pricesFile: env.PRICES_FILE ?? new URL('../../../data/prices.json', import.meta.url).pathname,
  email: {
    // 'log' prints links to the server log (dev). 'resend' or 'ses' for real email.
    provider: env.EMAIL_PROVIDER ?? 'log',
    from: env.EMAIL_FROM ?? 'Bunyaad <no-reply@bunyaad.dev>',
    resendKey: env.RESEND_API_KEY,
  },
  github: {
    clientId: env.GITHUB_CLIENT_ID,          // GitHub login (OAuth app or GitHub App user auth)
    clientSecret: env.GITHUB_CLIENT_SECRET,
    appId: env.GITHUB_APP_ID,                // GitHub App for pull requests
    appPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
    appSlug: env.GITHUB_APP_SLUG,
    apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
  },
  paddle: {
    env: env.PADDLE_ENV ?? 'sandbox',
    clientToken: env.PADDLE_CLIENT_TOKEN,
    webhookSecret: env.PADDLE_WEBHOOK_SECRET,
    prices: {
      team_month: env.PADDLE_PRICE_TEAM_MONTH,
      team_year: env.PADDLE_PRICE_TEAM_YEAR,
      business_month: env.PADDLE_PRICE_BUSINESS_MONTH,
      business_year: env.PADDLE_PRICE_BUSINESS_YEAR,
    },
  },
  runner: {
    // How the worker executes customer code:
    //   'pool'   the worker never runs customer code; separate runner containers (no DB access, no secrets)
    //            claim runs through POST /api/runner/claim with RUNNER_POOL_SECRET (docker compose default)
    //   'ecs'    one Fargate task per run (AWS deployment)
    //   'docker' one throwaway container per run (needs a Docker daemon)
    //   'local'  tofu runs inside the worker itself: tests and development only. The worker holds the
    //            database password and MASTER_KEY, so production refuses it unless RUNNER_ALLOW_LOCAL=true.
    mode: env.RUNNER_MODE ?? 'docker',
    poolSecret: env.RUNNER_POOL_SECRET ?? '',
    allowLocal: !isProd || env.RUNNER_ALLOW_LOCAL === 'true',
    image: env.RUNNER_IMAGE ?? 'ghcr.io/opentofu/opentofu:1.10',
    tofuBin: env.TOFU_BIN ?? 'tofu',
    workRoot: env.RUNNER_WORKDIR ?? '/tmp/bunyaad-runs',
    timeoutMin: Number(env.RUN_TIMEOUT_MIN ?? 60),
  },
};
