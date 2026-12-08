# Architecture

```
browser ── index.html (built from src/app.html + catalog.js + cloud.js + shell.js by tools/build.py)
   │  same-origin JSON, session cookie
   ▼
api  (apps/api, Fastify, TypeScript)  ── Postgres 16 (RLS per org)
   ▲ one-run tokens                       ▲
   │                                      │ owner connection (claims, drift schedule, prices)
runner (OpenTofu)                      worker
```

## Frontend
- One single-page app, built into `index.html`. Never edit `index.html` by hand.
  - `src/app.html` holds the engine (catalog lookup `E()`, code generation `files()`, `policies()`, `planDiff()`, `price()`), the designer and the core pages.
  - `src/shell.js` holds navigation, routing (`#/p/<id>/<tab>`, `#/<page>`) and SaaS overrides of the core pages.
  - `src/cloud.js` holds the API client, sign-in, projects, deploy, team and billing.
- `CLOUD.on` is true in the signed-in SaaS. Without it the file runs as an offline demo with sample data. The SaaS must never show demo content, and `tests/e2e_cloud.py` checks this on every page.
- Fonts are self-hosted (`fonts/`). The design tokens live in `packages/design-tokens/tokens.css`; the app doesn't consume them yet.

## API (`apps/api/src`)
- **`routes/`:** `auth`, `orgs` (members, invites, tokens, audit), `projects` (versions, environments, variables), `runs`, `git` (GitHub/GitLab), `billing` (Paddle), `state` (OpenTofu HTTP backend), `oidc` (issuer), `runner` (managed runners), `agent` (self-hosted), `pricing`.
- **Tenancy:** `withOrg(orgId, tx)` sets `app.org_id`, and RLS policies filter by it. Cross-tenant lookups (`claim_run`, `resolve_api_token`, …) are SECURITY DEFINER functions.
- **Crypto:** per-org AES-GCM keys come from `MASTER_KEY` through HKDF and encrypt state, variables and tokens. RS256 keys sign the OIDC, state and runner tokens.

## Runs: who executes customer code
| Mode | Where OpenTofu runs | Secrets it can reach |
|---|---|---|
| `pool` (compose default) | The `runner` container; it claims runs via `POST /api/runner/claim` | Only the run's own job (one-run token, state token, OIDC token) |
| `ecs` (AWS) | One Fargate task per run, no inbound access, outbound 443 only | Same as `pool` |
| agent | The customer's own machine | The customer's own credentials |
| `local` | Inside the worker | **Everything.** Tests and development only; refused in production |

A run goes: queued → (needs_approval) → running → succeeded / failed / canceled. A reaper fails runs that are stuck.

## Data
- **Migrations:** `apps/api/migrations/00N_*.sql`. They are additive only and applied at start by `migrate.ts`.
- **Key tables:** `orgs`, `memberships`, `projects`, `design_versions` (graph + files, append-only), `environments`, `state_versions`, `runs`, `run_logs`, `audit_log`, `billing_events`, `price_snapshots`.

## Deployment
- **Docker Compose:** `db`, `api`, `worker` and `runner`.
  - Postgres sits only on an internal network.
  - The runner sits on a separate internal network that has the API but not the database.
- **AWS (`infra/aws`):** RDS, ECS (api, worker, runner tasks), ALB with TLS, and Secrets Manager. GitHub Actions deploys only after CI passes on `main`.

## Decisions
- No customer cloud keys are stored; runs use short-lived OIDC tokens.
- Servers use OpenTofu only, never the Terraform CLI. Generated code supports both.
- The stack stays as it is (vanilla JS, Fastify, Postgres). The frontend gets split into modules page by page rather than migrated to a framework.
