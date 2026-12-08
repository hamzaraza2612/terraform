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

## 7. Remaining risks after PR #5 (honest list)
- **Docker host trust.** The compose orchestrator holds the Docker socket, which is equivalent to root on the host. It runs no customer code and sits only on the internal `runners` network. A bug in it would still be serious.
- **The network policy is a host script** (`scripts/runner-firewall.sh`). It must run after every reboot. Without it, a job container can reach host services; the control test proves that.
- **Containers share the host kernel.** Job containers are not VMs; a kernel exploit would escape them. For hostile multi-tenant workloads, prefer ECS (Fargate micro-VMs) or gVisor/Kata.
- **A job's own token is readable by its own code.** Customer code can read its run's token, state token and OIDC token (all scoped to that run and environment). It can post fake logs or a failure for its own run. It cannot forge the plan an approver sees: the server parses the plan bytes.
- **Internet egress is open** (cloud APIs, provider registry). Customer code can send its own run's data anywhere.
- **AWS changes are written but not applied.** The new runner execution role, read-only root filesystem and dropped capabilities still need `tofu plan`/`apply` in the real account.
- **Superusers bypass FORCE RLS.** The compose Postgres user is a superuser, so FORCE RLS protects only non-superuser owners. The app runs as `bunyaad_app`, which is never a superuser.
