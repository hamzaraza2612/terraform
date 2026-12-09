# Product audit

Audited `main` at `17cc0de` (8 Dec 2026). Every screen was opened as a new user, light and dark, at 1280, 1440 and 1920 px with real scrollbars. All test suites were run, and the API was read with security in mind. The fixes made since then are in `BUILD_STATUS.md`.

## 1. What works (verified by tests or by hand)
- **Sign-in:** sign-up, password login, magic link and GitHub OAuth work. Sessions use httpOnly, SameSite=Lax cookies, every request is checked against its own origin, and the login rate limit is strict.
- **Organizations and access:** organizations, roles (owner, admin, developer, viewer), invites, seat limits, API tokens, and an audit log that cannot be edited.
- **Tenant isolation:** Postgres row-level security is on for every org table, and the app role is `NOBYPASSRLS`. A test proves tenant A cannot read tenant B.
- **Projects and the designer:** projects on 5 clouds, with 80 or more resource types per cloud. The visual designer has drag, connect, an inspector, zones, undo, blueprints and a ⌘K palette.
- **Code generation:** Terraform/OpenTofu output split into `main`, `variables`, `providers`, `locals`, `outputs`, `tfvars` per environment and a test file. The designer also produces security checks, list-price cost per environment, and versions with conflict detection.
- **Runs:** OpenTofu plan, apply, destroy and drift run with encrypted per-environment state, state locking, encrypted variables (secrets are write-only) and masked logs. A test runs real OpenTofu.
- **Runners:** ECS runs one task per run with a one-run token, no secrets and no access into the VPC. A self-hosted agent pulls work outbound.
- **Cloud access and Git:** OIDC issuer for AWS, Azure and GCP, so no cloud keys are stored. GitHub pull requests, GitLab merge requests and read-only GitHub folder import.
- **Billing:** Paddle checkout and webhooks with HMAC, a 5-minute window and replay protection. Plan limits are enforced on the server.

## 2. Incomplete
- ~~Approvals happen before the plan.~~ Fixed in PR #5 (reviewed-plan approvals).
- **The Code tab is read-only.** There is no editor and no sync from code back to the diagram (only paste-import).
- **Import:** GitHub only, one folder, no `module` expansion. No ZIP or GitLab import.
- **Environments:** fixed to dev, staging and prod. No custom environments, cloning, comparison or promotion.
- **Cost:** list prices plus usage assumptions only. Actual billing isn't connected, and there's no currency setting.
- **Missing pages:** no public website (visitors only see a sign-in form). No GDPR export or deletion.
- **No email verification or explicit password reset.** The magic link works as account recovery.

## 3. Architecturally weak
- **The frontend is one 175 KB file.** `src/app.html` holds the whole app, with global state `S`, template strings and two CSS blocks where the later one overrides the earlier. Demo-only and SaaS-only paths are mixed and told apart by `CLOUD.on`.
- **The design tokens aren't used.** `packages/design-tokens/tokens.css` exists, but the app keeps its own copy of the values.
- **The resource catalog is hand-written** (`src/catalog.js`), not built from provider schemas.
- **The worker uses the database owner connection** to claim runs (it bypasses RLS by design). It could be narrowed to SECURITY DEFINER functions only.

## 4. Unsafe (found → status)
| Severity | Finding | Status |
|---|---|---|
| Critical | Docker Compose ran customer HCL inside the worker (`RUNNER_MODE=local`), next to the database owner password and `MASTER_KEY`. A `data "external"` block could read every tenant. | **Fixed (PR #3).** |
| Critical | The PR #3 fix still ran customer code in the same container as the pool secret, where a same-UID child process can read `/proc/<pid>/environ`. A control test proves this was readable. | **Fixed (PR #5).** A trusted orchestrator starts one disposable container per run, which holds only its own run's token. Verified in real containers by `tests/runner_isolation.py`. |
| High | Admins could turn off approval for prod. | **Fixed.** The API refuses it. |
| High | Approval was given before the plan existed. | **Fixed (PR #5).** Reviewed-plan approval: the exact plan hash is approved and those bytes are applied. |
| Medium | Environment PATCH returned the sealed-variables ciphertext. | **Fixed.** |
| Medium | Fonts loaded from Google, sending visitor IPs to a third party (a GDPR issue). | **Fixed.** Fonts are self-hosted. |
| Medium | Deploy ran on push even when CI was red, and failed silently without its settings. | **Fixed.** Deploy is gated on CI and lists missing settings. |
| Medium | RLS was ENABLE, not FORCE (the table owner bypassed it). | **Fixed (PR #5).** FORCE RLS on every tenant table. Definer functions run as the no-login `bunyaad_definer` role. Superusers still bypass RLS (see OPERATIONS). |
| High | The AWS runner task used the shared ECS execution role, which can read Bunyaad's secrets. | **Fixed (PR #5).** A runner-only execution role. The task now has a read-only root filesystem, drops all capabilities, and has a stop timeout. Not applied to a real account yet. |
| Medium | Approvers see a plan summary derived inside the sandbox, so customer code could forge it. | **Fixed (PR #5).** The server reads actions, addresses and prior state from the plan bytes itself (`plan-file.ts`). |
| Medium | No email verification, so anyone can sign up with any address. | Open. |
| Low | The audit log has no hash chain. | Open. |

## 5. UI/UX that needs a redesign
- **The diagram is unreadable at 1280 and 1440 px.** Blueprints open at 45–47% zoom, and the code drawer takes a third of the height.
- **Numbers disagree across pages.** The resource count shows 17, 21 or "5 of 21", and cost by service doesn't add up to the total.
- **The health score misleads.** It shows a green 81 while a high-severity finding blocks merging, and an empty board scores 100.
- **Navigation:**
  - Import is in three places.
  - The "From a blueprint" card offers no blueprint.
  - Drift and import share one page.
- **500 resources** stay smooth to scroll, but the zones become single tall columns and the links become a wall.
- **Pages the brief asks for are missing:** the public site, Terraform Studio, Approval Center, Environments, Git Integrations, Organization Settings and Import Infrastructure.

## 6. Missing for a commercial SaaS
A public website with pricing, docs and security pages; a reviewed-plan approval flow; ZIP import; an editable Studio; GDPR export and deletion; email verification; Postgres backups and restore docs; deploy settings in GitHub; and the legal pages' company name, address and support email.

## 7. Phase 2 review (PR #6): found and fixed, with adversarial tests
| Severity | Finding | Status / proof |
|---|---|---|
| Critical | The job container ran OpenTofu as the same uid as the agent, with `BUNYAAD_RUN_TOKEN` in its environment. Customer code could read the token and call `/api/runner/finish`, `/plan` or `/logs`: it could forge a success or upload a plan. | **Fixed.** The agent starts as root with only CHOWN/SETUID/SETGID/KILL, reads the token from stdin, and runs OpenTofu as uid 1000 in its own process group, killing every customer process after each command. `tests/runner_isolation.py`: a malicious provider (plan) and provisioner (apply) find 0 runner tokens. Every credential they can read (state token, OIDC token) is refused by all runner endpoints. The agent's environ, memory and stdin are unreadable, and kill on PID 1 is denied. |
| High | Job tmpfs was `noexec` (Docker's default), so real provider plugins could not run. | **Fixed.** `exec` is set explicitly. Found by the adversarial test. |
| High | Network policy was manual: jobs could start before the firewall existed or after a reboot flushed it. | **Fixed (fail closed).** The orchestrator runs a canary on the job network before claiming and rechecks every 60 s. It claims nothing unless metadata, private ranges and the host answer "administratively prohibited", the API is reachable and there is no IPv6 path. A systemd unit installs the policy at boot. Tested: no claims without rules; claims after install; reboot with a queued job; rules removed at runtime. |
| Medium | IPv6 was not covered by the policy. | **Fixed.** IPv6 rules on the job bridge, the job network has IPv6 disabled, and the script fails if IPv6 is on without ip6tables. The canary refuses a global IPv6 address or a default route. |
| Medium | The plan parser trusted lengths and offsets, mapped unknown actions to "unknown", and accepted a missing prior state. | **Fixed.** Strict ZIP/protobuf bounds, a ratio limit and exact sizes. Unknown actions and plan formats are refused. Prior state and lineage/serial are required, and counts must add up. 30 malformed-input tests (41 after Phase 3); a refused plan fails the run. |
| Low | On phones the project tabs overlapped, and the review dialog scrolled sideways with overlapping text. | **Fixed.** Covered by the browser test. |
| Low | `iam:PassRole` was not limited to ECS. | **Fixed:** `iam:PassedToService = ecs-tasks.amazonaws.com`. |

## 8. Phase 3 review (PR #7): found and fixed, with tests
| Severity | Finding | Status / proof |
|---|---|---|
| Critical | Jobs from different runs shared one bridge, and the firewall did not block job-to-job traffic. One customer's provider could connect to a listener in another customer's concurrent job. | **Fixed.** `enable_icc=false`; the firewall allows only the API IP and port, then rejects the job subnet and all traffic to the job range. The canary now starts a real peer listener and must see it blocked. `runner_isolation.py` §7: two jobs at once, a listener in B, A scans the whole job range and is blocked, and A still reaches the API and DNS. Controls: on a plain network the scan succeeds. An injected job-to-job ACCEPT and an unhooked chain both stop claims. |
| Critical | During plan, customer code got the environment's write identity and could change the cloud outside approval. | **Fixed for Bunyaad's own identity (emulated); see §9 for alternative credentials.** A separate read-only plan identity; OIDC subject and claim carry `phase`; plans fail rather than fall back to the write identity; OCI/DO refused for managed runs. `api.test` "cloud identity": a plan token cannot assume the apply role, the plan role cannot write, an approved apply gets the write role, a staging token is refused. **Not tested in a real AWS, Azure or GCP account.** |
| High | The ZIP reader trusted the central directory only. An archive whose local headers said something else (another name, method, CRC), with overlapping entries or prepended/trailing data, could be read differently by OpenTofu than by the reviewer. | **Fixed.** Local and directory agree on name, flags, method, CRC and sizes (or a matching data descriptor); entries tile the file exactly; end record last, no comment; CRC32 checked. 11 hostile-archive tests. |
| High | Customer processes that left their process group (setsid, double fork) could still run while the agent read or cleaned up files, and files were checked by path. | **Fixed.** Kill-and-reap until `/proc` shows no uid 1000 process, `--init` as PID 1; on failure the run fails and no file is touched. Files are opened once (`O_NOFOLLOW`) and validated on the fd. `runner_isolation.py` §8. |
| Medium | The canary failed on kernels without IPv6 (sysctl missing). | **Fixed.** IPv6 sysctls only where the kernel has IPv6. |

## 9. Emergency review of PR #7 (PR #8): found and fixed, with tests
| Severity | Finding | Status / proof |
|---|---|---|
| Critical | The firewall accepted ESTABLISHED,RELATED before rejecting job-to-job traffic, so a connection opened before the policy (or during a change) survived. | **Fixed.** Job-to-job and job-to-private are rejected in any state, before any established acceptance. Only API replies and internet replies are accepted as established. `runner_isolation.py` §9: a live A→B connection is cut when the policy is installed (B receives nothing more), while a live connection to the API keeps working. Control: the connection works before the policy. |
| Critical | Replacing the policy removed it first and then added it (a window without protection). The systemd `ExecStop` removed the rules while jobs could still run. | **Fixed.** Make-before-break generations, verified before the old one goes; a half-built generation is rolled back. No `ExecStop`. `--remove` is refused while job containers run. §9: 5 replacements while a job probes its neighbour every 5 ms let 0 connections through; the same prober catches a 0.4 s gap (control). |
| High | A cached "policy OK" (60 s) could authorize claims after the policy was lost, and running jobs were not stopped. | **Fixed.** The cache is now 15 s and only gates claims. Each job's agent checks the policy itself before customer code starts and every 10 s while it runs. The orchestrator's watchdog re-checks every 15 s and kills running jobs on a gap. §9, two real jobs running under the real orchestrator: (a) rules flushed by hand, (b) a higher-priority `FORWARD` ACCEPT for job-to-job. In both, both jobs are stopped and failed with "network policy was lost", nothing new is claimed, and claims resume once the policy is back. |
| Critical | Managed runs could bring their own long-lived cloud credentials (sensitive `TF_VAR_*`, provider `access_key`/`client_secret`/`credentials`, role chaining, `.aws/credentials` with `HOME` set to the workspace) and so write during plan, outside approval. | **Fixed for every known configuration path; not for runtime downloads.** `credential-guard.ts` refuses runs and variables (`static_credentials`); OpenTofu gets no ambient credentials (`HOME` outside the project, AWS shared files `/dev/null`, Azure CLI/MSI off, metadata off). `api.test` "managed runs: no alternative…". **A provider or data source that downloads a credential at run time cannot be stopped, so there is no universal read-only plan guarantee.** Documented in `docs/CLOUD_IDENTITY.md`. |
| High | A plan identity could be saved without an apply identity (applies ran with none), and GCP/Azure settings could be incomplete. | **Fixed.** Identities are saved only as complete pairs (Azure tenant and subscription; GCP provider and service-account emails), and only for the project's cloud. An apply never runs on the plan identity. OCI/DO are refused for all managed runs, plans included. |
| Medium | CI's go-live step ignored failures (`|| true`). Compose published plain HTTP on 0.0.0.0 by default. The cost page implied a comparison with the real bill. | **Fixed.** `tests/preflight_check.py` asserts NOT READY for broken or unsafe settings, READY for complete ones, and checks a real migrated database. Port 8080 binds 127.0.0.1 by default. Cost figures are labelled list-price estimates. |

## 10. Release review (PR #9 consolidation): found and fixed, with tests
| Severity | Finding | Status / proof |
|---|---|---|
| Critical | Provider blocks inside **downloaded modules** (fetched by `tofu init`) were never checked, so a remote module could configure static keys or role chaining during plan. | **Fixed.** After init, a managed run scans `.terraform/modules` (no symlinks, size and count limits, unreadable means refused) plus the project files, before plan. api.test "credential guard: adversarial…" (module with `assume_role`, symlinked module file). Not exercised with a real remote download. |
| High | HCL scanner bypasses: bare provider labels (`provider aws {`), `dynamic "assume_role"`, nested strings inside `${ }` that desync the scanner, the `awscc` provider, Google `external_credentials`, JSON provider lists. | **Fixed.** The scanner handles nested templates, directives, escapes, heredocs and comments, and refuses any file it cannot close. Adversarial tests cover every listed auth setting of aws/awscc/azurerm/azuread/azapi/google/google-beta, in HCL (quoted, bare, CRLF) and JSON (object and list forms), plus 9 evasion prefixes and 6 malformed files. `tests/guard_generated.py`: every design the app generates for the 5 clouds still passes. |
| High | `managed` followed the environment's *current* pool. A run queued as managed whose environment was then switched to a self-hosted pool skipped the credential checks on Bunyaad's runner. | **Fixed.** Managed if either the run's own pool or the environment's is Bunyaad's. api.test "credential guard call sites…". |
| High | Preflight reported missing migrations as WARN; checked RLS but not FORCE RLS; silently skipped the RLS check when its query failed; `--no-db` said READY. | **Fixed.** Every database check fails closed, and `--no-db` exits 2. `tests/preflight_check.py` against a real Postgres: a missing migration, no migration table, RLS off, FORCE RLS off, RLS off on `orgs`, an empty schema, and a query denied by the catalog all give NOT READY, exit 1. |
| High | Managed apply/destroy could run in production before any real-account verification. | **Fixed.** Refused in production (`managed_apply_disabled`) at request and at claim, unless `MANAGED_APPLY=enabled-after-verification`. api.test "production: managed apply/destroy stays off…". Plans, drift and self-hosted runners are unaffected. |
| Medium | README claimed prices are "half or less of the cheapest comparable product", and the billing page showed a competitor price table; neither was independently substantiated. README test counts were stale. | **Fixed.** The claim and the table are removed. README states what is implemented, partial, credential-dependent, untested and not built. |
| Medium | Firewall persistence (systemd, Docker restart, boot) and the IPv6 route were not tested on a real host. | **Added** `tests/firewall_host.sh` to CI (systemd unit, Docker restart, cold Docker start, IPv6 on the job bridge with an IPv6 control). A real reboot: not verified. |

### Production safety review (code and configuration, not a live deployment)
| Area | Finding |
|---|---|
| Database connection | AWS: RDS `rds.force_ssl`, API and worker verify the CA (`DB_SSL_CA=/app/rds-ca.pem`, `rejectUnauthorized`). Compose: Postgres on an internal network only, never published, no TLS inside the host. |
| Tenant isolation | RLS and FORCE RLS on every tenant table; app role `bunyaad_app` without BYPASSRLS; preflight fails otherwise. Superusers still bypass RLS (OPERATIONS). |
| MASTER_KEY, OIDC key | AWS: Secrets Manager, read only by the API/worker execution role; never by runner tasks (separate execution role). Compose: `.env` mode 600. No key rotation tooling. |
| TLS | AWS: ALB TLS 1.2+ (`ELBSecurityPolicy-TLS13-1-2-2021-06`), HTTP→HTTPS 301, app security group only from the ALB. Compose: port 8080 on 127.0.0.1 by default; HTTPS needs your reverse proxy. |
| Firewall | Boot service with no `ExecStop`; make-before-break; three fail-closed checks. Verified in real Docker; systemd and IPv6 in CI. |
| Backups, rollback | AWS: RDS 14 days, deletion protection, final snapshot. Compose: documented `pg_dump`/`pg_restore` (tested by `tests/compose_smoke.py` in CI), no automatic job. Migrations forward-only; roll back the app, not the schema. |
| Docker socket | Only the orchestrator (trusted, runs no customer code) mounts it. It is root-equivalent on the host. |
| ECS roles | Runner tasks: own execution role (pull and logs only) and a task role with no permissions; worker may only `ecs:RunTask` that task definition and pass those two roles. **Not deployed.** |
| Limits and cleanup | Jobs: CPU, memory, pids, disk, timeout, read-only root, `--init`, all customer processes reaped, container removed (`--rm`). Services have compose CPU/memory limits. |
| Managed apply | Off in production until real-account verification (`MANAGED_APPLY`). |

## 11. Remaining risks (honest list)
- **Policy loss is detected, not prevented.** Someone with root on the host can still break the rules. Running jobs are then stopped within one check interval plus the probe time (measured across local and CI runs: 4–21 s). Connections during that window are possible: the policy protects jobs from each other, not from the host's root user.
- **Plan-phase credentials fetched at run time.** See above: arbitrary plan code with internet access can download and use a credential. Detection of configured credentials is pattern-based.
- **Cloud identity is verified only by emulation.** The trust and role logic is tested against a local STS-style check, not real AWS, Azure or GCP. Customers must configure trust exactly as in `docs/CLOUD_IDENTITY.md`; a read role that has write permissions is the customer's mistake and Bunyaad cannot detect it.
- **IPv6** is tested only in CI (`tests/firewall_host.sh`); the development sandbox has no IPv6.
- **Public internet and registry reach** from jobs is checked in CI only (the development sandbox has no direct internet).
- **Compose images** cannot be built in the development sandbox (no access to Docker Hub); `tests/compose_smoke.py` builds and runs the full stack in CI.
- **State token.** Customer code can read the state token of its own run, so it can read or overwrite that environment's state during the run. It cannot reach other environments, and it cannot finish runs.
- **Logs.** Customer code controls its own command output, so logs are not evidence. Run status and plan contents come from the agent and the server.
- **Docker host trust.** The orchestrator holds the Docker socket (root-equivalent) but runs no customer code. Job containers share the host kernel; use ECS/Fargate for hostile multi-tenant workloads.
- **AWS is not verified.** The runner task definition (root agent with 4 capabilities, read-only rootfs, runner-only execution role), metadata exposure (the ECS task metadata v4 and credentials endpoints are reachable by uid 1000), egress and timeouts are written and reviewed but **not tested in a real AWS account**. There is no hard stop for a hung Fargate task beyond the agent's own timeout and the database reaper, so a stuck task keeps running and costs money until the worker can stop it. That needs `ecs:StopTask`. **Not production-ready.**
- **Superusers bypass FORCE RLS** (see OPERATIONS).
