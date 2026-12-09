# Bunyaad

Draw cloud infrastructure on any of 5 clouds (AWS, Azure, Google Cloud, Oracle, DigitalOcean), get reviewed
Terraform / OpenTofu, see a monthly cost estimate from list prices, open a pull request, and plan with approvals.

> **Status: not production-ready.** The security boundaries are tested locally and in CI, but not yet in real
> cloud accounts. Managed apply/destroy is off in production (`MANAGED_APPLY`). Open items:
> [docs/LAUNCH.md](docs/LAUNCH.md) (S1–S6) and [FEATURE_MATRIX.md](FEATURE_MATRIX.md).

### What is real, partial, or still missing
| | |
|---|---|
| **Implemented and tested** | Accounts, orgs, roles, invites, API tokens; row-level security with FORCE RLS; per-org encryption; designer on 5 clouds; versions; reviewed plans with exact-plan approval; OpenTofu plan runs in isolated job containers (Docker); encrypted state backend; audit log; go-live check |
| **Partial** | Managed **apply/destroy**: works and is tested, but off in production until cloud identities and the runner are verified in real accounts. Drift checks: scheduled refresh-only plans, no unmanaged-resource scan |
| **Needs your keys** | GitHub sign-in and pull requests (GitHub App), Paddle payments (sandbox until you switch), email (Resend), live prices for AWS, GCP and DigitalOcean |
| **Not tested in real accounts** | AWS, Azure and GCP OIDC trust (emulated locally only); the AWS runner on ECS/Fargate (never deployed) |
| **Not built** | Actual cloud billing (cost figures are **list-price estimates**, not your bill); email verification; account deletion / GDPR export; budget alerts |
| **Legal** | Terms, privacy and refund pages are templates with placeholders; the go-live check fails until they are filled in |

Bunyaad is a multi-tenant SaaS:

- **Accounts:** sign-in with password, email link or GitHub; organizations, roles (owner, admin, developer, viewer, billing), invites, API tokens.
- **Tenant isolation:** every customer row is protected by Postgres row-level security; secrets, state and variables are encrypted with a per-organization key.
- **Projects:** designs saved as append-only versions, with conflict detection when two people edit.
- **Git:** pull requests (GitHub App or token, GitLab) with the generated code, cost change and check results.
- **Runs:** OpenTofu plan / apply / destroy with reviewed-plan approval (a second admin approves the exact plan), live logs, drift checks, encrypted HTTP state backend, self-hosted runner agent.
- **Cloud access:** short-lived OIDC identities for AWS / Azure / GCP, a read-only one for plans and a separate one for approved applies. Stored cloud keys are refused on Bunyaad's runners. The trust setup is **not yet tested in real accounts**, and plan code with internet access could still fetch a credential at run time ([docs/CLOUD_IDENTITY.md](docs/CLOUD_IDENTITY.md)). Oracle and DigitalOcean need a self-hosted runner.
- **Billing:** Paddle (merchant of record) checkout, webhooks and plan limits. Plan prices and limits live in `apps/api/src/plans.ts`. No price comparison with other products is claimed.
- **Prices:** cost figures are estimates from cloud list prices and your usage assumptions, not your bill. Daily sync from official price lists (Azure and Oracle need no key; AWS, GCP and DigitalOcean need one).
- **Audit log:** every change, append-only, CSV export.

## Run it on your computer (full SaaS)

Needs Docker.

```bash
git clone https://github.com/hamzaraza2612/terraform.git
cd terraform
./scripts/setup-env.sh          # writes .env with fresh secrets; on upgrades it only adds new settings
docker compose up -d --build    # db, api, worker and the runner orchestrator
sudo ./scripts/install-runner-firewall.sh   # job network policy as a boot service; nothing runs without it
# open http://localhost:8080 and create an account
```

- Sign-in links and invites are printed in the logs until you add an email provider: `docker compose logs -f api`.
- Optional keys (GitHub, Paddle, email, price APIs) go in `.env`; restart with `docker compose up -d`.
- Stop: `docker compose down`. Data stays in the `pgdata` volume. Back up `.env`: without `MASTER_KEY` stored secrets cannot be read.
- HTTPS, backups and restore: [docs/OPERATIONS.md](docs/OPERATIONS.md). Status and plan: `BUILD_STATUS.md`, `FEATURE_MATRIX.md`, `REVAMP_ROADMAP.md`.

Without Docker (development): start Postgres, then in `apps/api`: `npm install`, `npm run dev` (API + web on :8080) and `RUNNER_MODE=local npx tsx src/worker.ts` (runs plans inside the worker: development only). Needs `tofu` on PATH.

The old static demo (no accounts, sample data) still works: open `index.html`, or `docker compose -f docker-compose.static.yml up -d --build`.

## Go live on AWS

Infrastructure code is in `infra/aws` (OpenTofu): VPC, Postgres (RDS, encrypted, TLS enforced), ECS Fargate for API and worker,
one isolated Fargate task per customer run, load balancer with TLS 1.2+, WAF, Secrets Manager, KMS, alarms.

> **Not yet deployed or verified.** This code passes `tofu fmt` but has never been applied to an AWS account; the
> Fargate runner in particular is unverified (docs/LAUNCH.md S3). Keep `MANAGED_APPLY` unset until it is.

1. **Accounts you need:** an AWS account, a domain name, and later Paddle (payments), a GitHub App, and an email sender (Resend).
2. **State bucket (once):** `aws s3 mb s3://<your-state-bucket>` with versioning on.
3. **First apply:**
   ```bash
   cd infra/aws
   cp terraform.tfvars.example terraform.tfvars   # set domain_name, alert_email
   tofu init -backend-config="bucket=<your-state-bucket>" -backend-config="region=us-east-1"
   tofu apply -target=aws_ecr_repository.repo      # image repositories first
   ```
4. **Push images** (tag = `latest` or a commit SHA):
   ```bash
   for t in api worker runner; do target=$t; [ $t = api ] && target=app
     docker build -f apps/api/Dockerfile --target $target -t <ecr>/bunyaad/$t:latest . && docker push <ecr>/bunyaad/$t:latest; done
   ```
5. **Full apply:** `tofu apply`. If the domain is not in Route 53, add the DNS records from the `certificate_validation_records` output and point the domain at `load_balancer_dns`.
6. **Keys:** fill the `integrations` secret (GitHub, Paddle, Resend, price APIs) in Secrets Manager, then restart the services.
7. **Continuous deploy:** `.github/workflows/deploy.yml` builds, pushes and applies on every push to `main` using GitHub OIDC (set the repository variables listed in the file).

Expected AWS cost before customers: roughly $150 to $250 per month (a list-price estimate, not measured) (2 small API tasks, 1 worker, db.t4g.small single-AZ, NAT gateway, load balancer, WAF). Turn on `db_multi_az` when customers depend on it.

## Tests

All run in CI (`.github/workflows/ci.yml`); current counts are in `BUILD_STATUS.md`.
```bash
cd apps/api && npm install && npm test            # API: real Postgres + OpenTofu
python3 tests/e2e_cloud.py                         # browser: SaaS pages and flows
python3 tests/e2e_plans.py                         # browser: reviewed-plan approval
python3 tests/qa.py; python3 tests/qa5.py; python3 tests/qa_conn.py; python3 tests/qa_ux.py   # designer, 5 clouds
python3 tests/test_pricing.py                      # price sync parsers
sudo python3 tests/runner_isolation.py             # real Docker: job isolation, firewall, cleanup
python3 tests/guard_generated.py                   # every generated design passes the credential guard
python3 tests/preflight_check.py                   # go-live check (set PREFLIGHT_DB for the database part)
sudo bash tests/firewall_host.sh                   # systemd unit, Docker restart, IPv6 (disposable host only)
```

## Live cloud prices

Cost estimates use **real list prices from each cloud's official price source**, refreshed every 24 hours.

| Cloud | Source | Key needed |
|---|---|---|
| AWS | AWS Price List Query API (`GetProducts`) | IAM user with only `pricing:GetProducts` |
| Azure | Azure Retail Prices API | none |
| Google Cloud | Cloud Billing Catalog API | API key with Cloud Billing API enabled |
| Oracle | OCI public price list API | none |
| DigitalOcean | DigitalOcean API `/v2/sizes` (Droplets, Kubernetes nodes) | read-only API token |

**With Docker** (a `pricing` container runs next to the app):
```bash
cp .env.example .env      # add the keys you have; Azure and Oracle work without any
docker compose up -d --build
docker compose logs pricing   # shows how many prices were fetched per cloud
```

**Without Docker:**
```bash
python3 pricing/sync.py --out data/prices.json   # reads keys from environment variables
python3 -m http.server 8000                      # open http://localhost:8000
```

How it shows in the app (Cost page):
- **live**: the price came from the cloud's price list, with source, region and how old it is.
- **list**: no live price for that item (no key, SKU not matched, or region not synced). The bundled list price is used and the page says why.
- Prices are on-demand / pay-as-you-go in USD. Discounts, savings plans, reserved pricing, taxes and free tiers are not included.

To price more resources or regions, edit `pricing/catalog.json` (maps each Terraform resource and size to a price-list SKU) or set `PRICING_REGIONS=aws=us-east-1,eu-west-1;azure=eastus,westeurope`.

## What it does

Parts marked *demo* show sample data in the static demo only; the SaaS hides them or shows real data.

| Page | Purpose |
|---|---|
| Overview | Estimate vs budget, security score, pending changes, drift, "needs your attention" list |
| Design | Board with services for AWS, Azure, Google Cloud, Oracle and DigitalOcean; blueprints; live code |
| Changes | Plan (+ / ~ / −), change requests with checks (validate, policies, tests, cost, data loss) and approvals |
| Security | Policy findings with one-click fixes, architecture checks, compliance readiness, company policies |
| Cost | List-price estimates, usage assumptions, per-environment cost (actual spend and savings: *demo*) |
| Drift & import | Drift checks (SaaS: refresh-only plans), unmanaged-resource scan (*demo*), import existing Terraform code |
| Modules | Team module registry with versions, provider versions |
| Catalog | Every service, what it connects to, and the connection resources it creates |
| Activity / Settings | Audit trail; project, region, engine, team roles, integrations |

Generated files: `main.tf`, `variables.tf`, `providers.tf`, `locals.tf`, `outputs.tf`, `tests/security.tftest.hcl`, `envs/{dev,staging,prod}.tfvars`, `README.md`.

## Project structure

```
index.html                 built web app (designer + SaaS pages)
src/app.html               designer UI and engine (/*CATALOG*/ and /*CLOUD*/ placeholders)
src/catalog.js             service catalog, prices and outputs per cloud
src/cloud.js               SaaS layer in the browser: sign-in, projects, deploy, team, billing
tools/build.py             combines src/ into index.html
apps/api/                  API, worker, runner (TypeScript, Fastify, Postgres)
  migrations/              SQL schema with row-level security
  src/routes/              auth, orgs, projects, git, billing, runs, state, oidc, agent, runner, pricing
  src/runner/execute.ts    runs OpenTofu for one job (container or host)
  src/worker.ts            claims runs, drift checks, price sync, stuck-run reaper
  src/agent.ts             self-hosted runner for customer networks
  Dockerfile               targets: app, worker, runner
infra/aws/                 OpenTofu for production on AWS
pricing/                   live price sync from official cloud price lists
scripts/setup-env.sh       creates .env with fresh secrets
docker-compose.yml         full SaaS on one machine
docker-compose.static.yml  old static demo (nginx)
.github/workflows/         CI tests and AWS deploy
tests/                     browser and pricing tests
```

After editing anything in `src/`, rebuild:

```bash
python3 tools/build.py
```

## Extending the catalog

Every service is one line in `src/catalog.js`:

```
'<terraform_type>|<Label>|<category>|<equivalence key>|<attributes>'
```

Attributes are `path:type(options)=default`, separated by `;`.

| Type | Meaning |
|---|---|
| `s` `n` `b` | string, number, boolean |
| `e(a\|b*)` | choice; `*` marks a risky option |
| `p` / `x` | boolean that is risky when true (public) / when false (security) |
| `c` / `k` | CIDR list / CIDR string checked for `0.0.0.0/0` |
| `l` | list of strings |
| `v` | Terraform variable |
| `j` | raw expression |
| `r(type.attr)` / `R(...)` / `q(...)` | reference / list of references / reference written as a one-item list |
| `T(type.attr\|tpl %s)` | reference inside a string template |
| `o` | empty block |

Flags after the type: `!` required, `?` only when chosen (no auto-pick), `+` create a dedicated one, `^` drop the whole block when this reference is empty.

**Connection resources** (attachments, listeners, associations) use an equivalence key that starts with `~` and names their two ends, for example:

```
'aws_volume_attachment|Disk attachment|lnk|~diskatt:volume_id,instance_id|device_name:s=/dev/sdf;volume_id:r!(aws_ebs_volume);instance_id:r!(aws_instance)'
```

They are created automatically when two services are connected on the board.

**Architecture checks** live in `ARCH` in `src/app.html`, one line each:

```
'aws_lb<aws_lb_listener.load_balancer_arn|med|has no listener, so it receives no traffic'   // needs an incoming link
'aws_cloudwatch_metric_alarm>alarm_actions|low|notifies no one when it fires'               // needs an outgoing link
```

Using the same equivalence key across clouds (`vm`, `db-pg`, `~diskatt`, …) is what lets a design convert between providers.

## Known limits

- Covers the main services of each cloud, not every resource in each provider.
- Prices are on-demand list prices from official price lists; discounts, savings plans, tax and free tiers are not included.
- Every generated change goes through plan and review; apply to production needs an approval.
- Bitbucket and Azure DevOps pull requests, SAML single sign-on and SCIM are not built yet (GitHub and GitLab are).
- The AWS infra code is formatted and reviewed but has not been applied to a real account yet.
