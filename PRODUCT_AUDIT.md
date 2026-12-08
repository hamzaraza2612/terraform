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
- **Approvals happen before the plan.** An approver approves a run before its plan exists, and the apply then runs whatever plan it computes. That plan can include destroys.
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
| Critical | Docker Compose ran customer HCL inside the worker (`RUNNER_MODE=local`), next to the database owner password and `MASTER_KEY`. A `data "external"` block could read every tenant. | **Fixed.** A separate runner container with no secrets, plus a network split. |
| High | Admins could turn off approval for prod. | **Fixed.** The API refuses it. |
| High | Approval is given before the plan exists (see section 2). | Open: next on the roadmap. |
| Medium | Environment PATCH returned the sealed-variables ciphertext. | **Fixed.** |
| Medium | Fonts loaded from Google, sending visitor IPs to a third party (a GDPR issue). | **Fixed.** Fonts are self-hosted. |
| Medium | Deploy ran on push even when CI was red, and failed silently without its settings. | **Fixed.** Deploy is gated on CI and lists missing settings. |
| Medium | RLS is ENABLE, not FORCE (the table owner bypasses it). | Open: roadmap. |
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
