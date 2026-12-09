# Build status

Read this first when resuming work. The plan is in `REVAMP_ROADMAP.md`, the gaps are in `FEATURE_MATRIX.md`, and the architecture is in `ARCHITECTURE.md`.

## Release: `revamp/p0-launch-blockers` → `main` (consolidated PR #9 = PRs #3–#8 plus the release fixes)
**Status: not production-ready.** Open: real-account verification of AWS/Azure/GCP identities and of the ECS runner (docs/LAUNCH.md S2, S3); filled-in legal pages; Paddle production keys; an email provider. Managed apply/destroy is off in production until then (`MANAGED_APPLY`).

Release fixes on top of PR #8:
- **Preflight fails closed.** Missing migrations, RLS or FORCE RLS off, a failing check or an empty schema are all FAIL; `--no-db` exits 2.
- **Credential guard.**
  - The HCL scanner refuses anything it cannot close.
  - It now catches bare labels, dynamic blocks, `awscc`, Google `external_credentials` and JSON lists.
  - Downloaded modules are scanned after init.
  - The managed check also follows the run's own pool.
  - GCE metadata is off for managed OpenTofu.
- **Production gate.** Managed apply/destroy is off in production until verified (`MANAGED_APPLY`).
- **Claims.** The half-price claim and the competitor table are removed; README states what is real, partial, credential-dependent, untested and missing.
- **CI.**
  - `tests/firewall_host.sh`: systemd unit, Docker restart, boot path, IPv6.
  - `tests/guard_generated.py`.
  - `tofu validate`.
  - `tests/compose_smoke.py`: the full Compose stack built and used end to end.

## Earlier branch: `revamp/p0-security-trust` (from `main` 17cc0de)
**Done:**
- **Runner isolation (critical).**
  - The compose worker no longer runs customer code; `RUNNER_MODE=pool` is the default.
  - A new `runner` service (`src/runner-pool.ts`) claims runs with `RUNNER_POOL_SECRET` and gets a one-run token.
  - The runner has no database access, no `MASTER_KEY`, a read-only root filesystem and no capabilities.
  - Postgres sits on an internal network.
  - Production refuses `RUNNER_MODE=local`, preflight checks the runner mode, and `setup-env.sh` adds the secret to an existing `.env`.
- **No sample data in the SaaS.**
  - Removed: the team list and role switcher, simulated integrations, savings, actual spend, the compliance scorecard, "acme" modules and the "nightly release check" claim.
  - New projects start with no owner, cost center or budget, and empty tags are left out of generated code.
  - Guardrail settings persist with each version.
- **Production protection.**
  - New projects open on dev.
  - The API refuses to turn off prod approval.
  - Environment responses no longer include sealed data.
- **UI fixes.**
  - The empty-board message is readable.
  - The connect handle is a 24 px target at any zoom.
  - Links are styled, severity pills pass AA contrast, the Team icon is right, the palette icon isn't stretched, and plurals are fixed.
- **Fonts are self-hosted** (Inter, OFL) at `/fonts/*` with an immutable cache. The CSP no longer allows Google.
- **CI:** the SaaS e2e suite runs in CI. Deploy runs only after CI passes on `main`, and skips with a list of missing repository variables.
- **Static compose:** fixed to point at `Dockerfile.static`.
- **Docs:** `PRODUCT_AUDIT.md`, `ARCHITECTURE.md`, `FEATURE_MATRIX.md`, `REVAMP_ROADMAP.md`, `docs/OPERATIONS.md` (HTTPS, backups, restore).

## Branch `revamp/p0-first-run` (stacked on the one above)
- **Diagram:** fits to width at 70% or more, starts with the code drawer closed, and leaves room under the board for the toolbar.
- **One resource count** everywhere. Cost by service includes usage-based costs, so it adds up to the total.
- **Health score:** any high finding keeps it at 64 or below. An empty board shows no score, and the "gain N points" text is correct.

## Branch `revamp/p0-reviewed-plans` (stacked on `revamp/p0-first-run`; PR #5)
- **Reviewed-plan approvals:**
  - plan → server-read summary (`plan-file.ts`) → sealed plan, hash, expiry and warnings;
  - approve by hash (four-eyes; production destroy confirmation) or reject;
  - apply the exact bytes;
  - a design change, state change or expiry invalidates the plan;
  - one apply per environment (unique index);
  - review dialog in Deploy.
- **Runner isolation (compose):** the trusted `runner-orchestrator.ts` starts one disposable job container per run. `runner-pool.ts` (secret in the same container as customer code) is removed. `scripts/runner-firewall.sh` sets the network policy.
- **AWS:** runner-only execution role, read-only rootfs, capabilities dropped, stop timeout, `run_timeout_min` variable. Not applied to a real account.
- **Database:** migration 007 adds FORCE RLS on every tenant table, puts definer functions under `bunyaad_definer` with a fixed search_path, and revokes CREATE on the public schema.

## Branch `revamp/p0-runner-boundary` (stacked on PR #5; PR #6)
- **Run token boundary.**
  - The agent (root, 4 capabilities) holds the token, which arrives on stdin.
  - OpenTofu runs as uid 1000 in its own process group, and every customer process is killed after each command.
  - Plan files are read safely.
  - ECS uses the same model. PassRole is limited to ECS.
- **Fail-closed network policy.**
  - A canary runs before claims (`net-probe.ts`), with IPv6 rules.
  - A systemd unit and installer set it up at boot.
  - The compose job bridge is named `bny-jobs0`, with IPv6 off.
- **Strict plan parser:** ZIP and protobuf bounds, refused actions and formats, prior state required.
- **Browser test `tests/e2e_plans.py`.** The review dialog layout was fixed for phones, and project tabs no longer overlap on phones.
- **Bugs found by the new tests:** the tmpfs was `noexec`; libuv chdirs before setuid; chown order without DAC_OVERRIDE.

## Branch `revamp/p0-cross-run` (stacked on PR #6; PR #7)
- **Job-to-job isolation.** `enable_icc=false`; firewall allows only `API_IP:API_PORT`, rejects the job subnet and all traffic to the job range; the canary checks a real peer listener and other API ports.
- **Read-only plan identity.** Separate plan and apply identities for AWS, Azure and GCP; OIDC subject and claim carry `phase`; no fallback to the write identity; OCI/DO refused for managed runs. `docs/CLOUD_IDENTITY.md`.
- **Strict ZIP validation** in `plan-file.ts`.
- **Cleanup.** Kill and reap every uid 1000 process before reading files (`--init`); fd-based file checks; a run with surviving processes fails and its files are not touched.

## Branch `revamp/p0-launch-blockers` (stacked on PR #7; PR #8)
- **Firewall lifecycle.** Job-to-job and job-to-private traffic is rejected in any state, before any "established" acceptance. Replacement is make-before-break by generation. There is no `ExecStop`, and `--remove` is refused while jobs run.
- **Policy loss stops work.** Each job's agent checks the policy before customer code and every 10 s; the orchestrator's watchdog kills running jobs on a gap. The claim cache is 15 s and gates only claims.
- **Managed runs: no alternative credentials.** `credential-guard.ts` refuses stored credential variables, provider auth settings, role chaining and credential files. OpenTofu runs with no ambient credentials. Identities are saved only as complete pairs, and OCI/DO are refused for all managed runs.
- **Launch.**
  - The README uses the firewall installer.
  - The CI go-live check asserts outcomes (`tests/preflight_check.py`), and preflight fails if the network policy is switched off.
  - Port 8080 binds 127.0.0.1 by default.
  - The rollback, TLS and backup checklist is in `docs/LAUNCH.md`.
  - Cost figures are labelled list-price estimates.

## Test results (local; Postgres 16 and tofu 1.10.7)
| Suite | Result |
|---|---|
| `apps/api npm test` | 32/32 pass on the release branch, locally and in CI (new: the job's state address) (new: credential guard adversarial inputs for every provider auth path; guard call sites and the pool switch; production apply gate); 28/28 on PR #8 (new: managed runs refuse alternative credentials; identity pairs; job agent enforces the network policy itself); 27/27 on PR #7 (new: cloud identity by phase; 11 hostile ZIP archives); 26/26 on PR #6 (new: plan-file parser hostile inputs); 25/25 on PR #5 (new: plan file plain/encrypted, reviewed plans, concurrent applies, runner tokens, runner termination, orchestrator, FORCE RLS, tenant mutation + pool reuse) |
| `apps/api tsc --noEmit` | clean |
| `tests/e2e_cloud.py` | 67/67 pass on the release branch and on PR #8 and PR #7 and on `revamp/p0-first-run` (62/62 on the first branch) (new: sample-data sweep, empty board, dev default, no third-party requests, font cache) |
| `tests/qa.py`, `qa5.py`, `qa_ux.py` | pass, with an empty failure list (qa: 5 clouds; qa_ux: 70 checks) |
| `tests/qa_conn.py` | pass (it failed on `main` locally: the drop point fell outside a zoomed node; fixed, plus a 24 px target check) |
| `tests/test_pricing.py` | pass |
| `docker compose config` | valid |
| `docker compose build` / `up` and the end-to-end smoke test | CI job `compose` (`tests/compose_smoke.py`): 42/42 PASS on a real Docker host. Covers: every image built; firewall boot service; stack up; health; 7/7 migrations; RLS + FORCE RLS; preflight database part; browser sign-up, project, design save, code and zip export; API login; a plan in a job container; logs; job cleanup; managed apply refused in production; prod plan review, wrong-hash refusal, exact-hash approval, apply; encrypted state; restart persistence; `pg_dump`/`pg_restore` with the data and secrets intact and a plan afterwards. It found a real bug (job state address used `PUBLIC_URL`), now fixed. Not runnable in the development sandbox (Docker Hub blocked) |
| `tests/guard_generated.py` | 6/6 pass: every design generated for AWS (66 resources), Azure (52), GCP (47), Oracle (41) and DigitalOcean (22) passes the credential guard |
| `tests/firewall_host.sh` | CI: 12/12 PASS: installer, unit enabled and active, tied to docker.service, policy present after a Docker restart, DOCKER-USER first, stop leaves rules, restart replaces them, cold Docker start installs them (boot path), IPv6 control reaches a peer on another bridge, IPv6 on the job bridge blocked. A real reboot: NOT VERIFIED. Development sandbox: NOT VERIFIED (no systemd, no IPv6) |
| `npm audit --omit=dev` | 0 vulnerabilities |
| `tests/runner_isolation.py` | 83/83 pass with real Docker on the release branch locally; 84/84 in CI (adds public internet, DNS and the provider registry from a job) and on PR #8 (new §9: established flow cut on install; 5 replacements with 0 leaks plus a 0.4 s-gap control; removal refused while jobs run; rules flushed and a higher-priority ACCEPT while two real jobs run: both stopped in 4–21 s across runs, no claims, recovery). 64/64 on PR #7 (new: cross-run scan with two concurrent jobs, peer canary, injected ACCEPT and unhooked chain, lingering processes, symlink/replace/hard link/owner/size). 44/44 on PR #6: a malicious provider (plan) and provisioner (apply) cannot read the run token or use any credential on the runner control API; agent environ, memory and stdin unreadable; no claims without the network policy; reboot and runtime rule removal; host, private, metadata, API, IPv6; timeout kill; 2 controls |
| `tests/preflight_check.py` | 21/21 pass: NOT READY for missing, non-production, dev-key, http, local-runner, policy-off, short-secret and template-legal settings; `--no-db` exits 2; READY only with a real migrated database; NOT READY for a missing migration, no migration table, RLS off, FORCE RLS off, RLS off on orgs, an empty schema, a verification query denied |
| `tests/e2e_plans.py` | 34/34 pass (also on the release branch, PR #7 and #8): plan review in the browser, light and dark, 1440 and 390 px
| `infra/aws` | `tofu fmt -check` clean; `tofu validate` PASS in CI ("The configuration is valid"); never applied to an AWS account |

**Not run here:**
- `docker compose build`/`up` in this sandbox: Docker works but the image registry is blocked. The job image used in the isolation test is built from host binaries with the same `docker run` flags (`jobArgs`). CI runs the real stack (`tests/compose_smoke.py`).
- AWS deploy: the repo variables aren't set.

## Next (in order)
1. Test the plan and apply identities in real AWS, Azure and GCP test accounts (read-only checks only).
2. Apply the AWS changes in a real account and run the isolation probes there; add an ecs:StopTask watchdog.
3. Import page with ZIP upload.
4. Editable Terraform Studio.
5. Public website.

## Blocked on the owner
- AWS repository variables for deploy.
- Legal company name, address and support email.
- WorkOS keys.
- Paddle production keys.
