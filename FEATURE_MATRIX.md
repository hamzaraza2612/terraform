# Feature matrix

**Status key:**
- **Verified:** implemented and covered by a test.
- **Improve:** implemented but needs work.
- **Partial:** only part of the feature exists.
- **UI only:** looks real but nothing is saved or runs on the server.
- **Missing:** not built.
- **Broken:** doesn't work.
- **Credentials:** works only once external keys are set.
- **Not prod-ready:** works, but not safe or solid enough for launch.

Each status is backed by the evidence listed next to it.

| Area | Feature | Status | Evidence / gap |
|---|---|---|---|
| Auth | Sign-up, login, logout, sessions | Verified | api.test "sign up…" |
| Auth | Magic link | Verified | api.test |
| Auth | GitHub OAuth sign-in | Credentials | Needs GITHUB_CLIENT_ID/SECRET |
| Auth | Email verification | Missing | Any address can sign up |
| Auth | Password reset | Partial | Magic link works as recovery; no reset form |
| Auth | WorkOS / SSO | Missing | Phase 2 |
| Orgs | Create/switch orgs, roles, invites, seats | Verified | api.test "roles, invites…" |
| Orgs | API tokens | Verified | api.test |
| Orgs | Audit log (append-only, CSV export) | Verified | api.test; no hash chain |
| Orgs | Organization settings page | Partial | Name only, via the account menu |
| Orgs | GDPR export / deletion | Missing | Roadmap |
| Tenancy | RLS on every org table | Verified | api.test "every table…" |
| Tenancy | FORCE RLS; no tenant context means no rows; definer functions as a no-login role | Verified | api.test "database: FORCE RLS…", "database: tenant A…" (empty result, not an error) |
| Designer | 5 clouds, palette, drag, connect, inspector | Verified | qa5, qa_conn, e2e |
| Designer | Zones layout ("Tidy"), changes view | Improve | Unreadable at 1280/1440; no network view |
| Designer | Undo | Verified | qa |
| Designer | Redo, duplicate, group, export diagram | Missing | |
| Designer | 500+ resources | Improve | 60 fps scroll; layout and edges unreadable |
| Designer | Text-to-blueprint box ("Generate") | Improve | Keyword match, not AI; label must say so |
| Code | Multi-file generation, tfvars per environment, tests file | Verified | qa, e2e |
| Code | Terraform / OpenTofu engine switch | Verified | qa |
| Code | Editable Studio (Monaco), code → diagram sync | Missing | Code tab is read-only |
| Code | `tofu validate` on generated code | Partial | Runs in plan; no standalone validate |
| Import | Paste HCL → diagram | Verified | qa_ux |
| Import | GitHub folder import (read-only, limits) | Verified | api.test "import…" |
| Import | ZIP upload, GitLab import, module expansion | Missing | Roadmap |
| Convert | Cross-cloud conversion (equivalence keys) | Improve | e2e; no report, confidence or pricing comparison |
| Convert | Conversion into a new project/version | Partial | Saves a new version; doesn't create a separate project |
| Environments | dev / staging / prod with separate encrypted state | Verified | api.test |
| Environments | Encrypted variables, write-only secrets | Verified | api.test |
| Environments | Custom environments, cloning, comparison, promotion | Missing | |
| Cost | List prices × usage assumptions, per environment | Verified | qa, test_pricing |
| Cost | Live price sync (AWS, Azure, GCP, Oracle, DO) | Credentials | AWS/GCP/DO need keys; Azure and Oracle are public |
| Cost | Actual billing, currency setting, budget alerts | Missing | The SaaS labels every figure as a list-price estimate and says Bunyaad does not read the cloud bill |
| Cost | Savings suggestions | UI only | Sample data; hidden in the SaaS |
| Security | Policy checks + one-click fixes | Verified | qa, qa5 |
| Security | Compliance scorecard | UI only | Sample mapping; hidden in the SaaS |
| Runs | Plan / drift with OpenTofu | Verified | api.test (real tofu) |
| Runs | Managed apply / destroy (Bunyaad's runners) | Partial | Works and is tested (api.test, runner_isolation), but **refused in production** (`managed_apply_disabled`) until `MANAGED_APPLY=enabled-after-verification`, after cloud identities and the runner are verified in real accounts (docs/LAUNCH.md S2, S3). Self-hosted runners can apply |
| Runs | Four-eyes approval | Verified | api.test "business plan…", "reviewed plans…" |
| Runs | Plan file parsed as hostile input (strict ZIP/protobuf, unknown actions refused). One reading of the archive: local headers match the directory (name, flags, method, CRC, sizes), entries tile the file with no gaps, overlaps or shared offsets, end record last with no comment, CRC32 checked | Verified | api.test "plan file parser…" (41 cases, 11 of them ambiguous or inconsistent archives) |
| Runs | Approve one exact plan (hash); apply those bytes; invalidated by design/state change or expiry; prod destroy confirmation | Verified | api.test "reviewed plans…", "plan file…", "concurrent applies…", "runner termination…" |
| Runs | Plan review screen | Verified | tests/e2e_plans.py (34 checks: counts, warnings, four-eyes, wrong hash, expiry, design/state invalidation, prod destroy confirmation, reject, cancel, light/dark, 1440/390 px) |
| Runs | Production approval cannot be turned off | Verified | api.test "production protection" |
| Runs | Cancel (waiting runs), timeouts, reaper | Verified | api.test |
| Runs | Compose: orchestrator + disposable job container per run; agent/customer user split; run token unreadable by customer code | Verified | tests/runner_isolation.py (83 checks in total, real Docker, malicious provider in plan + provisioner in apply, controls); also in CI |
| Runs | Network policy fails closed (canary before claims, boot service, IPv6) | Verified | tests/runner_isolation.py (no claims without rules, rules removed at runtime); tests/firewall_host.sh in CI (systemd unit enabled, Docker restart, cold Docker start = boot path, IPv6 on the job bridge). A real host reboot: not verified |
| Runs | Job-to-job isolation (jobs reach only the API IP and port, DNS and the public internet) | Verified | tests/runner_isolation.py §7: two jobs at once, a listener in one, the other scans the whole job range and is blocked; API, other API ports, DNS; an injected job-to-job ACCEPT and an unhooked chain both stop claims. Public registry reach checked in CI only |
| Runs | Customer processes stopped and reaped before files are read; files read by fd (no follow, regular file, one link, owner, size) | Verified | tests/runner_isolation.py §8 (setsid/double-fork lingerers, symlink to the agent's /proc, a file swapped under a running loop, hard link, root-owned, oversized) |
| Runs | Firewall lifecycle: job-to-job rejected in any state; make-before-break replacement; no removal while jobs run; each job checks the policy before and during the run; watchdog stops jobs on loss | Verified | tests/runner_isolation.py §9 (established flow cut, 5 replacements with 0 leaks + control, refused removal, rules flushed and higher-priority ACCEPT with two running jobs: both stopped, no claims, recovery) |
| Runs | Managed runs refuse customer-supplied cloud credentials: variables (saved, requested, claimed), provider auth for aws/awscc/azurerm/azuread/azapi/google/google-beta (HCL and JSON, bare labels, dynamic blocks, role chaining), credential files, downloaded modules after init; no ambient credentials | Verified (known paths) | api.test "credential guard: adversarial…", "credential guard call sites…", "managed runs: no alternative…"; tests/guard_generated.py (every generated design accepted). Runtime downloads by plan code cannot be stopped; detection is pattern-based |
| Runs | Plan-phase read-only cloud identity (AWS, Azure, GCP); OIDC subject bound to org, project, environment and phase; identities only as complete pairs | Not tested in real accounts | Code + api.test "cloud identity": local STS-style trust emulation only. Not tested in a real AWS, Azure or GCP account. See docs/CLOUD_IDENTITY.md |
| Runs | Managed plan/apply for OCI and DigitalOcean | Unsupported | No OIDC write/read split; plans and applies refused with `unsupported_managed`. Use a self-hosted agent |
| Ops | Go-live check (preflight) | Verified | tests/preflight_check.py in CI: NOT READY for broken/unsafe settings; READY only with a real migrated database; FAIL for a missing migration, RLS off, FORCE RLS off, an empty schema, a failing verification query; `--no-db` exits 2 |
| Runs | AWS: one Fargate task per run, runner-only execution role | Not prod-ready | **Never deployed or verified.** Code reviewed and `tofu fmt` clean; not applied to an AWS account |
| Runs | Self-hosted agent | Verified | api.test |
| Runs | Cloud access via OIDC (no stored keys) | Credentials | Customer sets up a role or federation; never tested against real AWS, Azure or GCP |
| Git | GitHub pull request with generated files | Verified | api.test (mocked GitHub) |
| Git | GitLab merge request | Partial | Code exists; no test, no UI flow |
| Git | Webhooks, branch picker, commit history | Missing | |
| Billing | Paddle checkout, portal, webhooks | Credentials | Verified with signed test events |
| Modules | Private module registry | UI only | Hidden in the SaaS; roadmap |
| Public site | Home, features, pricing, docs, security pages | Missing | Visitors see only sign-in |
| Ops | Docker Compose (db, api, worker, orchestrator) | Verified (CI host) | tests/compose_smoke.py in CI: every image built, stack used end to end, restart and backup/restore (42 checks); no automatic backup job |
| Ops | AWS deploy via GitHub Actions | Credentials | Repo variables are not set; deploy now skips and lists them |
| Ops | Legal pages | Not prod-ready | Placeholders for company name, address, email |
