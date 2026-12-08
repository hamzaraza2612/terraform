# Architecture

```
browser ── index.html (built from src/app.html + catalog.js + cloud.js + shell.js by tools/build.py)
   │  same-origin JSON, session cookie
   ▼
api  (apps/api, Fastify, TypeScript)  ── Postgres 16 (RLS per org)
   ▲ one-run tokens                       ▲
   │                                      │ owner connection (claims, drift schedule, prices)
job container per run (OpenTofu)       worker
   ▲ started by the orchestrator (pool secret + Docker socket, no customer code)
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
- **Tenancy:** `withOrg(orgId, tx)` sets `app.org_id` (transaction-local), and FORCE RLS policies filter every tenant table by it. The app role `bunyaad_app` is not a superuser and has no BYPASSRLS. Cross-tenant lookups (`claim_run`, `resolve_api_token`, …) are SECURITY DEFINER functions owned by `bunyaad_definer` (no login, no BYPASSRLS, admitted by an explicit per-table policy) with `search_path = public, pg_temp`. New definer functions must be handed to that role: migration 007 shows how.
- **Crypto:** per-org AES-GCM keys come from `MASTER_KEY` through HKDF and encrypt state, variables and tokens. RS256 keys sign the OIDC, state and runner tokens.

## Runs: who executes customer code
| Mode | Where OpenTofu runs | What it can reach |
|---|---|---|
| `pool` + orchestrator (compose) | One disposable container per run, started by the trusted orchestrator. Settings: uid 1000, read-only rootfs, tmpfs `/tmp`, no capabilities, no-new-privileges, pids/memory/cpu limits, removed afterwards, on the `bunyaad_jobs` network (job IPs 172.29.0.128/25). `scripts/runner-firewall.sh` blocks metadata, private ranges and the host. | Its own one-run token, state token and OIDC token; the API; the internet |
| `ecs` (AWS) | One Fargate task per run, runner-only execution role, task role with no permissions, read-only rootfs, all capabilities dropped, egress 443/53 only, no VPC ingress | Same as above |
| agent | The customer's machine | The customer's own credentials |
| `local` | Inside the worker | Everything. Tests and development only; production refuses it |

The orchestrator (`runner-orchestrator.ts`) holds `RUNNER_POOL_SECRET` and the Docker socket and runs no customer code.
- **Before every claim** (cached for `POLICY_RECHECK_SEC`, default 60 s), it runs `net-probe.ts` in a throwaway container on the job network. The policy must answer "administratively prohibited" for metadata, private ranges and the host; the API must be reachable; and IPv6 must have no global address or default route. Otherwise nothing is claimed (fail closed). `scripts/install-runner-firewall.sh` installs the policy as a systemd unit that runs after Docker.
- **For each run** it starts one container: `docker run -i`, with the token written to stdin (not in argv, not in the env). The container runs `--user 0:0 --cap-drop ALL --cap-add CHOWN,SETUID,SETGID,KILL --security-opt no-new-privileges --read-only`, a tmpfs `/tmp` (exec), pids/memory/cpu limits, `--rm`, and the job network.

**Inside a job container there are two users.** The **agent** (`runner-task.ts`, root with those four capabilities) alone holds the run token and calls the runner control API (job, logs, plan, finish). **OpenTofu, providers and provisioners** run as uid 1000 in their own process group. They can't read the agent's `/proc` entries, memory or stdin, and they can't signal it; every uid-1000 process is killed after each OpenTofu command. The agent reads files that customer code wrote (the plan) only after those processes are gone, without following links, and with a size limit. Customer code can read only what OpenTofu itself needs: the state token, the OIDC token file and variables, all scoped to this run's environment, and none of them accepted by the runner control API.

### Apply and destroy: reviewed plans
1. Request: the run is created queued, in the plan phase. A unique index allows one apply/destroy per environment to be queued, waiting or running.
2. Plan phase: the runner runs `tofu plan -out` and uploads the plan file (`POST /api/runner/plan`).
3. The server reads the file itself (`plan-file.ts`: zip plus planfile protobuf; OpenTofu plan encryption is decrypted with the environment's passphrase). From it the server gets:
   - every address and its action (create, update, replace, delete);
   - the prior state's lineage and serial.
4. The server seals the plan with the org key and stores its sha256, warnings, the cost difference, and an expiry (`PLAN_TTL_HOURS`, default 24).
5. Environments with approval (prod always) wait in `needs_approval`. Others auto-approve that plan.
6. Approve: an admin posts the plan hash. Four-eyes applies. Production destroys and replaces need the project name typed in. The approval fails if the plan expired, a newer design version exists, or the state lineage/serial changed.
7. Apply phase: the claim re-checks validity, the job receives the stored bytes, the runner re-checks the hash and runs `tofu apply <plan>`. OpenTofu itself also refuses a stale plan.
8. Every step is audited with the plan hash. Plan bytes never go to the browser.

A run goes: queued (plan) → running → needs_approval | queued (apply) → running → succeeded / failed; or rejected / expired / canceled. The reaper fails runs whose runner died and expires unapproved plans.

## Data
- **Migrations:** `apps/api/migrations/00N_*.sql`. They are additive only and applied at start by `migrate.ts`.
- **Key tables:** `orgs`, `memberships`, `projects`, `design_versions` (graph + files, append-only), `environments`, `state_versions`, `runs`, `run_logs`, `audit_log`, `billing_events`, `price_snapshots`.

## Deployment
- **Docker Compose:** `db`, `api`, `worker`, `orchestrator`, plus `job-image`, which only builds the job image.
  - Postgres sits only on an internal network.
  - Job containers sit on `bunyaad_jobs`, which has the API but not the database. The orchestrator sits on the internal `runners` network.
- **AWS (`infra/aws`):** RDS, ECS (api, worker, runner tasks), ALB with TLS, and Secrets Manager. GitHub Actions deploys only after CI passes on `main`.

## Decisions
- No customer cloud keys are stored; runs use short-lived OIDC tokens.
- Servers use OpenTofu only, never the Terraform CLI. Generated code supports both.
- The stack stays as it is (vanilla JS, Fastify, Postgres). The frontend gets split into modules page by page rather than migrated to a framework.
