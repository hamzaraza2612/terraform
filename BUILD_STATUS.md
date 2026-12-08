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

## Test results (local; Postgres 16 and tofu 1.10.7)
| Suite | Result |
|---|---|
| `apps/api npm test` | 18/18 pass (new: pool runner, production protection) |
| `apps/api tsc --noEmit` | clean |
| `tests/e2e_cloud.py` | 67/67 pass on `revamp/p0-first-run` (62/62 on the first branch) (new: sample-data sweep, empty board, dev default, no third-party requests, font cache) |
| `tests/qa.py`, `qa5.py`, `qa_ux.py` | pass |
| `tests/qa_conn.py` | pass (it failed on `main` locally: the drop point fell outside a zoomed node; fixed, plus a 24 px target check) |
| `tests/test_pricing.py` | pass |
| `docker compose config` | valid |

**Not run here:**
- `docker compose up`: the sandbox has no Docker daemon.
- AWS deploy: the repo variables aren't set.

## Next (in order)
1. Reviewed-plan approvals (roadmap P0 item 2).
2. Import page with ZIP upload.
3. Editable Terraform Studio.
4. Public website.

## Blocked on the owner
- AWS repository variables for deploy.
- Legal company name, address and support email.
- WorkOS keys.
- Paddle production keys.
