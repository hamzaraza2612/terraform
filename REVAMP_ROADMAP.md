# Revamp roadmap

Ordered by launch impact. Each batch ships as its own pull request with tests. The stack stays as it is: vanilla JS modules, Fastify and Postgres.

## P0: public MVP
1. **Done:** runner isolation, removal of sample data from the SaaS, production protection, self-hosted fonts, and CI-gated deploy (PR `revamp/p0-security-trust`).
2. **Done (PR #5):** reviewed-plan approvals, a per-run job container with an orchestrator, FORCE RLS, and a runner-only AWS execution role. Original plan:
   - An apply first runs a plan and stores the plan file encrypted. It shows add/change/destroy counts with destroys marked, then waits.
   - An approver approves that exact plan (hash and version), and the runner applies the stored plan file.
   - Any change to the plan or state since then invalidates it. Production destroys need typed confirmation.
   - Additive migration: `runs.plan_sealed`, `runs.plan_sha`, status `planned`.
3. **First-run quality.**
   - The diagram opens at a readable zoom, with the code drawer closed by default.
   - One count function feeds every page (resources, cost by service including usage, health).
   - Any high-severity finding turns health red, and an empty board shows no score.
4. **Import Infrastructure page.**
   - ZIP upload: server-side unpacking in memory, `.tf`/`.tfvars` only, limits on size, file count and path depth, no symlinks, nothing executed, secret-like values flagged.
   - GitHub import moves here from Deploy.
   - Output: inventory, unsupported constructs, and the original files kept.
5. **Terraform Studio.**
   - An editable code view using a self-hosted CodeMirror 6 or Monaco bundle. User edits are saved per version.
   - Resources the parser understands update the diagram. Everything else is kept verbatim and labelled "not on the diagram".
6. **Public website** (home, features, pricing, docs, security): static pages served by the API, built from the same tokens and claiming only what this matrix verifies.
7. **Ops.**
   - A compose run on a real Docker host.
   - A `pg_dump` backup service plus restore docs (`docs/OPERATIONS.md`).
   - Repository variables set for deploy (owner action).

## P1
- **Frontend:** split `src/app.html` into ES modules (engine, designer, pages, shell), and have the app read `packages/design-tokens/tokens.css`.
- **Engine:** move it to TypeScript in `packages/engine` as pure functions, with golden-file tests on all 5 clouds.
- **Database:** done in PR #5 (FORCE RLS; no tenant context returns no rows). Optional later: raise an error instead of returning nothing.
- **Plans:** one entitlement service for seats, projects and runs.
- **GDPR:** JSON plus code-zip export, and organization deletion within 30 days.
- **Environments:** custom environments, cloning, comparison and promotion.
- **Catalog:** generate it from `tofu providers schema -json` (all 5 clouds, then Cloudflare, Kubernetes, Hetzner…). Resource types without a hand-made designer card stay usable as generic nodes with documentation links.
- **Conversion:** a conversion report (mapping, gaps, security differences, price comparison, confidence), saved as a new project.
- **Git:** GitLab import and merge-request UI, webhooks, branch picker, commit history.
- **Cost:** actual billing (AWS CUR, Azure Cost Management, GCP billing export) shown next to the estimates; currency setting; budget alerts.
- **Designer:** redo, duplicate, groups, PNG/SVG export, network view, and level-of-detail rendering for 500+ resources.
- **Auth:** email verification, a password reset form, and WorkOS SSO once the keys arrive.

## Needs the owner
- **Deploy:** AWS repository variables (`AWS_REGION`, `AWS_DEPLOY_ROLE_ARN`, `ECR_REGISTRY`, `STATE_BUCKET`, `DOMAIN_NAME`, `ROUTE53_ZONE_ID`, `ALERT_EMAIL`).
- **Legal pages:** company name, address and support email.
- **Sign-in:** WorkOS keys.
- **Billing:** Paddle production keys.
