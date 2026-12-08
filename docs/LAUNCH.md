# Go-live checklist (launch: 9 December 2026)

Deploys run from `main`: every push to `main` builds the images and applies `infra/aws` (`.github/workflows/deploy.yml`).
Going live = merging the `phase1` pull request into `main` once the items below are done.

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
| 4 | Merge the `phase1` → `main` pull request; watch the deploy workflow go green | GitHub Actions | ☐ |
| 5 | Smoke test: "LIVE SITE OK" | `scripts/smoke.sh https://your-domain` | ☐ |
| 6 | Real walk-through on a phone and a laptop: sign up by email link → create project → Tidy → change something → Changes view → Changes page → connect GitHub → Import from GitHub → open pull request → (sandbox) buy Team | the live site | ☐ |
| 7 | Confirm the alert email subscription (AWS sends a confirmation mail to ALERT_EMAIL) | inbox | ☐ |

## If something goes wrong

- **Bad release:** re-run the last good deploy workflow run (it applies with that commit's image tag), or locally `tofu apply -var image_tag=<last good sha>` in `infra/aws`.
- **Migration 005** (row-level security on billing events) only adds a rule; to undo: `ALTER TABLE billing_events DISABLE ROW LEVEL SECURITY; DROP POLICY tenant ON billing_events;`.
- **Emails not arriving:** check Resend dashboard → domain verified; server log lines start with `[email]` when the provider is not set.
- **Payments:** if Paddle is not approved yet, leave `PADDLE_ENV=sandbox`; nobody can be charged by mistake.

## First 48 hours

- Watch the alert email and CloudWatch alarms (5xx errors, unhealthy hosts, database CPU, database storage).
- Check the server log once after start: in production it prints every preflight warning.
- Expected AWS cost before customers: about $150–250 a month (README).

## Known limits at launch (say so if users ask)

- Single sign-on (SAML) is "coming soon" on Business.
- Import reads GitHub only (GitLab/Bitbucket next) and does not expand `module` blocks yet; the import report lists what was not drawn.
- Self-service data export and account deletion are by email request until the export feature ships (privacy policy says 30 days).
