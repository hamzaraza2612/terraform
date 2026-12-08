# Build status

Read this first when resuming work. The plan is in `REVAMP_ROADMAP.md`, the gaps are in `FEATURE_MATRIX.md`, and the architecture is in `ARCHITECTURE.md`.

## Current branch: `revamp/p0-security-trust` (from `main` 17cc0de)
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

## Test results (local; Postgres 16 and tofu 1.10.7)
| Suite | Result |
|---|---|
| `apps/api npm test` | 25/25 pass on PR #5 (new: plan file plain/encrypted, reviewed plans, concurrent applies, runner tokens, runner termination, orchestrator, FORCE RLS, tenant mutation + pool reuse) |
| `apps/api tsc --noEmit` | clean |
| `tests/e2e_cloud.py` | 67/67 pass on `revamp/p0-first-run` (62/62 on the first branch) (new: sample-data sweep, empty board, dev default, no third-party requests, font cache) |
| `tests/qa.py`, `qa5.py`, `qa_ux.py` | pass |
| `tests/qa_conn.py` | pass (it failed on `main` locally: the drop point fell outside a zoomed node; fixed, plus a 24 px target check) |
| `tests/test_pricing.py` | pass |
| `docker compose config` | valid |
| `tests/runner_isolation.py` | 39/39 pass with real Docker: two tenants in parallel; probes for secrets in `/proc`, Docker socket, rootfs, capabilities, pids/memory limits, database, host service, metadata, API, workspace; timeout kill. Controls prove the probes detect exposure |
| `infra/aws` | `tofu fmt -check` clean; `tofu validate`/`plan` not run (provider registry blocked here) |

**Not run here:**
- `docker compose build`/`up`: Docker works but the image registry is blocked. The job image used in the isolation test is built from host binaries with the same `docker run` flags (`jobArgs`).
- AWS deploy: the repo variables aren't set.

## Next (in order)
1. Apply the AWS changes in a real account and run the isolation probes there.
2. Browser test for the plan review dialog.
3. Import page with ZIP upload.
4. Editable Terraform Studio.
5. Public website.

## Blocked on the owner
- AWS repository variables for deploy.
- Legal company name, address and support email.
- WorkOS keys.
- Paddle production keys.
