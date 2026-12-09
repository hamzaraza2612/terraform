# Go-live checklist (launch: 9 December 2026)

Deploys run from `main`. Every push to `main` builds the images and applies `infra/aws` (`.github/workflows/deploy.yml`, after CI passes and the repository variables are set).
Going live means merging the reviewed pull request stack into `main` (a person merges; nothing merges itself) once the items below are done.

## Security blockers (must be true before real customers)
| # | Item | How to check | Done |
|---|------|--------------|------|
| S1 | **Job network policy installed as a boot service** on every Docker host that runs customer jobs | `sudo ./scripts/install-runner-firewall.sh`. Then `docker compose logs orchestrator` shows no "Not claiming runs" lines, and `systemctl status bunyaad-runner-firewall` is active | ☐ |
| S2 | **Cloud identities tested in your own test accounts**: Bunyaad has **not** tested AWS, Azure or GCP trust in real accounts | Per `docs/CLOUD_IDENTITY.md`: a plan token must be refused by the apply role, and the plan role must fail a write call (read-only checks only) | ☐ |
| S3 | **AWS runner (ECS/Fargate) verified in a real account**: never deployed yet | Run `tests/runner_isolation.py`-style probes from a Fargate task: no metadata credentials, no task-role permissions, egress 443/53 only | ☐ |
| S4 | **Port 8080 not reachable from outside** (compose) / HTTPS listener with TLS 1.2+ and an HTTP→HTTPS redirect (AWS, `infra/aws/edge.tf`) | `curl http://<server-ip>:8080/healthz` fails from another machine; `curl -I http://your-domain` shows a 301 to https | ☐ |
| S5 | **Backups**: AWS RDS keeps 14 days of automated backups, with deletion protection and a final snapshot (`infra/aws/database.tf`). Compose has **no** automatic backup job: schedule the `pg_dump` from `docs/OPERATIONS.md` and copy it off the machine | Restore one backup into a scratch database before launch | ☐ |
| S6 | **Preflight green** with production settings, database included | `npm run preflight` exits 0 (`--no-db` exits 2: not a go-live result) | ☐ |
| S7 | **Managed apply stays off** until S2 and S3 are done | `MANAGED_APPLY` unset: applies on Bunyaad's runners are refused in production; plans, drift and self-hosted runners work. Set `MANAGED_APPLY=enabled-after-verification` only afterwards | ☐ |

Two tools tell you whether you are ready:
- `cd apps/api && npm run preflight` with the production settings loaded: checks every setting, the database, row-level security and the legal pages. Exit code 1 = not ready.
- `scripts/smoke.sh https://your-domain` after each deploy: 15 outside checks (pages, health, database, security headers, https redirect, legal pages, prices).

## Tonight (things that take hours to be approved, start them first)

| # | Task | Why it can't wait | Done |
|---|------|-------------------|------|
| 1 | **Paddle: submit the domain for approval.** Needs the live site with Terms, Privacy and Refund pages. | Approval can take 1–3 business days. Until then keep `PADDLE_ENV=sandbox` and launch with the Free plan; paid plans show the "Choose" button but only test cards work. | ☐ |
| 2 | **Resend: add the domain and its DNS records** (SPF, DKIM). | Without it sign-in links and invites are never delivered. DNS takes minutes to hours. | ☐ |
| 3 | **Fill the legal pages** in `legal/` (company name, address, support email, governing law; delete the grey "Template" note). Have them read by someone qualified. | Paddle checks them; preflight fails until done. | ☐ |
| 4 | **GitHub App** (pull requests + repo import) and **GitHub OAuth app** (sign-in): create both, callback `https://your-domain/api/auth/github/callback`. | Without them users must paste a personal token. | ☐ |

## Launch morning

| # | Step | Command / where | Done |
|---|------|-----------------|------|
| 1 | Keys in Secrets Manager: `core` (MASTER_KEY from `openssl rand -base64 32`, OIDC_PRIVATE_KEY from `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048`, APP_DB_PASSWORD) and `integrations` (Resend, GitHub, Paddle). **Store MASTER_KEY offline too:** losing it makes saved secrets unreadable. | AWS console → Secrets Manager | ☐ |
| 2 | GitHub repository variables for deploy: AWS_DEPLOY_ROLE_ARN, AWS_REGION, ECR_REGISTRY, DOMAIN_NAME, ROUTE53_ZONE_ID, ALERT_EMAIL, STATE_BUCKET | repo Settings → Variables | ☐ |
| 3 | Preflight with production settings: no FAIL lines | `npm run preflight` | ☐ |
| 4 | A person merges the reviewed pull requests into `main` (S1–S6 done); watch the deploy workflow go green | GitHub Actions | ☐ |
| 5 | Smoke test: "LIVE SITE OK" | `scripts/smoke.sh https://your-domain` | ☐ |
| 6 | Real walk-through on a phone and a laptop: sign up by email link → create project → Tidy → change something → Changes view → Changes page → connect GitHub → Import from GitHub → open pull request → (sandbox) buy Team | the live site | ☐ |
| 7 | Confirm the alert email subscription (AWS sends a confirmation mail to ALERT_EMAIL) | inbox | ☐ |

## If something goes wrong

- **Bad release:** re-run the last good deploy workflow run (it applies with that commit's image tag), or locally `tofu apply -var image_tag=<last good sha>` in `infra/aws`.
- **Migrations are forward-only:** roll back the app, not the schema.
  - 001–007 add tables, columns, row-level security and grants; none drops data. 006 widens the run status check (adds `rejected`, `expired`), and 007 turns on FORCE RLS.
  - An app older than 006 does not know the new statuses, so don't roll back across 006 once real runs exist. Restore the RDS snapshot from before the deploy instead (anything written after it is lost).
  - Never edit `schema_migrations` or remove migration files.
- **Emails not arriving:** check Resend dashboard → domain verified; server log lines start with `[email]` when the provider is not set.
- **Payments:** if Paddle is not approved yet, leave `PADDLE_ENV=sandbox`; nobody can be charged by mistake.

## First 48 hours

- Watch the alert email and CloudWatch alarms (5xx errors, unhealthy hosts, database CPU, database storage).
- Check the server log once after start: in production it prints every preflight warning.
- Expected AWS cost before customers: about $150–250 a month (README). This is an estimate from list prices; check the real bill in AWS Billing after the first days.

## Known limits at launch (say so if users ask)

- Cost figures in the product are **estimates from cloud list prices** plus usage assumptions. Bunyaad does not read customers' cloud bills; actual spend can differ (discounts, credits, taxes, real usage).
- Plans on Bunyaad's runners use only the read-only identity, and stored keys and provider credentials are refused. But plan code can still fetch a credential from the internet at run time (`docs/CLOUD_IDENTITY.md`, "What this cannot guarantee").
- Oracle Cloud and DigitalOcean run only on a self-hosted runner.

- Single sign-on (SAML) is "coming soon" on Business.
- Import reads GitHub only (GitLab/Bitbucket next) and does not expand `module` blocks yet; the import report lists what was not drawn.
- Self-service data export and account deletion are by email request until the export feature ships (privacy policy says 30 days).
