# Bunyaad Cloud Studio (demo)

A visual designer for cloud infrastructure that writes Terraform / OpenTofu for you.
Pick a cloud, place services on a board, connect them, and get reviewed, policy-checked code.

> This is a working **front-end demo**. Billing, account scans, approvals and integrations use sample data, and the AI box matches keywords to blueprints.

## Run it

No install needed. It is a single HTML file.

- **Easiest:** download the repo and double-click `index.html`, or
- **Local server:**
  ```bash
  python3 -m http.server 8000
  # open http://localhost:8000
  ```
- **Docker:**
  ```bash
  docker compose up -d --build
  # open http://localhost:8080
  ```
  or without Compose:
  ```bash
  docker build -t bunyaad-studio .
  docker run -d -p 8080:8080 --name bunyaad-studio bunyaad-studio
  ```
  Stop with `docker compose down` (or `docker rm -f bunyaad-studio`). The image builds `index.html` from `src/`, serves it with nginx as a non-root user on port 8080, and exposes a health check at `/healthz`.
- **GitHub Pages:** Settings → Pages → Deploy from branch → select the branch and `/ (root)`. The app is then live at `https://<user>.github.io/terraform/`.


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

| Page | Purpose |
|---|---|
| Overview | Spend vs budget, security score, pending changes, drift, "needs your attention" list |
| Design | Board with services for AWS, Azure, Google Cloud, Oracle and DigitalOcean; blueprints; live code |
| Changes | Plan (+ / ~ / −), change requests with checks (validate, policies, tests, cost, data loss) and approvals |
| Security | Policy findings with one-click fixes, architecture checks, compliance readiness, company policies |
| Cost | Estimate vs actual, savings, usage assumptions, per-environment cost |
| Drift & import | Drift and unmanaged-resource scan (sample), import existing Terraform code |
| Modules | Team module registry with versions, provider versions |
| Catalog | Every service, what it connects to, and the connection resources it creates |
| Activity / Settings | Audit trail; project, region, engine, team roles, integrations |

Generated files: `main.tf`, `variables.tf`, `providers.tf`, `locals.tf`, `outputs.tf`, `tests/security.tftest.hcl`, `envs/{dev,staging,prod}.tfvars`, `README.md`.

## Project structure

```
index.html          built app (open this)
src/app.html        UI and engine (contains a /*CATALOG*/ placeholder)
src/catalog.js      service catalog, prices and outputs per cloud
tools/build.py      combines src/ into index.html
tests/              browser tests (Playwright)
Dockerfile          two-stage image: build with Python, serve with nginx
docker/nginx.conf   nginx site config (gzip, security headers, /healthz)
docker-compose.yml  one-command local run (app + price sync)
pricing/            live price sync: sync.py, catalog.json (resource -> SKU map), Dockerfile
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

## Tests

```bash
pip install playwright && playwright install chromium
cd tests
python3 qa5.py      # every service, connection type and architecture check on every cloud
python3 qa.py       # every page and flow, roles, all clouds, mobile/tablet layout
python3 qa_conn.py  # connecting IPs, subnets, disks; drag-to-connect
```

`qa5.py` also verifies the generated code: no missing required values, every `type.name` reference resolves, every `var.x` is declared, balanced braces, and no duplicate resource names.

## Known limits

- Covers the main services of each cloud, not every resource in each provider.
- Prices are sample list prices.
- The generated code is checked structurally; run `terraform validate` / `tofu validate` before applying it to a real account.
