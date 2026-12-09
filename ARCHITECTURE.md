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
| `pool` + orchestrator (compose) | One disposable container per run, started by the trusted orchestrator. Settings: uid 1000, read-only rootfs, tmpfs `/tmp`, no capabilities, no-new-privileges, pids/memory/cpu limits, removed afterwards, on the `bunyaad_jobs` network (job IPs 172.29.0.128/25). Docker inter-container traffic is off (`enable_icc=false`) and `scripts/runner-firewall.sh` allows only the API IP and port, then rejects the job subnet (other jobs), metadata, private ranges and the host. | Its own one-run token, state token and phase-bound OIDC token; the API port; DNS; the public internet |
| `ecs` (AWS) | One Fargate task per run, runner-only execution role, task role with no permissions, read-only rootfs, all capabilities dropped, egress 443/53 only, no VPC ingress | Same as above |
| agent | The customer's machine | The customer's own credentials |
| `local` | Inside the worker | Everything. Tests and development only; production refuses it |

The orchestrator (`runner-orchestrator.ts`) holds `RUNNER_POOL_SECRET` and the Docker socket and runs no customer code.
- **Sentinel.** A long-lived listener container on the job network (`bny-sentinel-*`) stands in for another customer's job; every check must find it blocked.
- **Before claiming** (a result is reused for at most `POLICY_RECHECK_SEC`, default 15 s), it runs `net-probe.ts` in a throwaway container on the job network.
- **Watchdog.** Every `POLICY_WATCH_SEC` (default 15 s) it checks again. On a gap it stops claiming and kills every job container; their runs fail with "the job network policy was lost".
- **The canary's targets.** The policy must answer "administratively prohibited" for metadata, private ranges, the host, the peer job and any other API port; the API port must be reachable; DNS must resolve; and IPv6 must have no global address or default route. Otherwise nothing is claimed (fail closed). `scripts/install-runner-firewall.sh` installs the policy as a systemd unit that runs after Docker.
- **Firewall chain** (`BNY-JOBS-<generation>`, hooked first in `DOCKER-USER` for traffic from and to the job range), in this order:
  1. job → `API_IP:API_PORT` tcp → accept;
  2. API replies (established) → accept;
  3. job → job subnet → reject (**any state**);
  4. job subnet → job → reject (any state);
  5. job → 169.254/16, 10/8, 172.16/12, 192.168/16, 100.64/10 → reject (any state);
  6. → job established/related → accept (internet replies);
  7. → job → reject;
  8. return.

  Because job-to-job and job-to-private come before any "established" acceptance, a flow that existed before the policy is cut. INPUT from the job range is rejected in any state, and ip6tables rejects the bridge. The script refuses to run without `br_netfilter`.
- **Lifecycle.** A replacement builds the new generation, hooks it in front, verifies it and only then removes the old one, so there is no unprotected moment; a half-built generation is rolled back. The systemd unit has no `ExecStop`. `--remove` is refused while job containers exist (or Docker can't be asked); `--remove --stop-jobs` kills them first.
- **For each run** it starts one container: `docker run -i --init`, with the token written to stdin (not in argv, not in the env). The container runs `--user 0:0 --cap-drop ALL --cap-add CHOWN,SETUID,SETGID,KILL --security-opt no-new-privileges --read-only`, a tmpfs `/tmp` (exec), pids/memory/cpu limits, `--rm`, and the job network.

**The job checks the policy itself.** With `BUNYAAD_NET_POLICY=enforce` and the sentinel's IP set by the orchestrator, the agent probes from inside its own network namespace before any customer code starts (fail fast: peer first). It probes again every `JOB_POLICY_WATCH_SEC` (default 10 s) while OpenTofu runs. On a gap it kills every customer process, marks the run tainted (no further command, no plan upload) and reports "the job network policy was lost". So no cached result, the orchestrator's included, can authorize customer code.

**Inside a job container there are two users.** The **agent** (`runner-task.ts`, root with those four capabilities) alone holds the run token and calls the runner control API (job, logs, plan, finish). **OpenTofu, providers and provisioners** run as uid 1000 in their own process group. They can't read the agent's `/proc` entries, memory or stdin, and they can't signal it; every uid-1000 process is killed after each OpenTofu command. After each command the agent kills and reaps uid 1000 processes until `/proc` shows none (5 s); if any survive, the run fails and no customer file is read or cleaned up. Files customer code wrote (the plan) are opened once with `O_NOFOLLOW|O_NONBLOCK`, then checked on the fd: regular file, one link, owned by uid 1000, within the size limit, and read through that fd (no path is reused). Customer code can read only what OpenTofu itself needs: the state token, the OIDC token file and variables, all scoped to this run's environment, and none of them accepted by the runner control API.

### Managed runs: no credentials but Bunyaad's
`credential-guard.ts` refuses managed runs (`static_credentials`), when they are requested and again when they are claimed, if:
- a variable's name or value is a cloud credential;
- a provider block (HCL, comment-, string- and heredoc-aware; or `.tf.json`) sets static keys, a profile, credential files, another client identity or role chaining;
- a file holds a credential value or is a credential/CLI config file.

Saving such a variable in a managed environment is refused too. OpenTofu runs with no ambient credentials:
- `HOME` is an empty `.bunyaad/home`;
- AWS shared files point to `/dev/null`;
- Azure CLI and MSI are off;
- instance metadata is disabled;
- the CLI config is `/dev/null`.

Self-hosted agent pools are not checked: they use the customer's own credentials, and the UI says so. Plan-phase code can still download a credential at run time; that limit is documented, not hidden (`docs/CLOUD_IDENTITY.md`).

### Cloud identity per phase
Each environment has a write (deploy) identity and a separate read-only plan identity (AWS role ARN, Azure client ID, GCP service account). The OIDC token subject is `org:<slug>:project:<p>:env:<e>:phase:<plan|apply>` with a `phase` claim. Plan jobs get only the read identity and a `phase:plan` token; apply jobs (after approval of the exact plan) get the write identity and a `phase:apply` token. If a write identity exists without a plan identity, plans fail with `identity_unsafe`: there is no fallback to the write identity. OCI and DigitalOcean have no managed split and are refused (use an agent). Trust policies: `docs/CLOUD_IDENTITY.md`.

### Apply and destroy: reviewed plans
1. Request: the run is created queued, in the plan phase. A unique index allows one apply/destroy per environment to be queued, waiting or running.
2. Plan phase: the runner runs `tofu plan -out` and uploads the plan file (`POST /api/runner/plan`).
3. The server reads the file itself (`plan-file.ts`: a strict zip reader that refuses any archive two readers could see differently, plus the planfile protobuf; OpenTofu plan encryption is decrypted with the environment's passphrase). From it the server gets:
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
