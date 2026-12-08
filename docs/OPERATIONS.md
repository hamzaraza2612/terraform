# Running Bunyaad with Docker Compose

## First start
```sh
./scripts/setup-env.sh          # writes .env with fresh secrets (never overwrites; adds new settings)
docker compose up -d --build    # db, api, worker, orchestrator (+ builds the job image)
sudo ./scripts/install-runner-firewall.sh   # once: network policy as a boot service (systemd)
docker compose exec api node dist/preflight.js   # what is still missing, in plain words
```

## HTTPS
- **Put a reverse proxy in front.** Caddy, nginx or a cloud load balancer terminates TLS and forwards to `127.0.0.1:8080`.
- **In `.env`:** set `BIND_ADDRESS=127.0.0.1` (so port 8080 is reachable only from the machine itself) and `PUBLIC_URL=https://your-domain`.
- **Headers:** the proxy must pass `Host`; the app checks the `Origin` header against it.
- **Nothing internal is published.** Postgres sits on an internal network. Job containers (one per run) reach the API and the internet, but never the database, the host or cloud metadata (with `runner-firewall.sh` installed).
- **The policy is a boot service** (`bunyaad-runner-firewall.service`, which runs after Docker and again whenever Docker restarts). The orchestrator checks it from inside the job network before claiming any run. If it is missing, no run starts and the orchestrator log says why: `docker compose logs orchestrator`. Runs wait in the queue until it is back. Without systemd, run `scripts/runner-firewall.sh` from your init system after Docker starts.
- **Use IMDSv2 with a hop limit of 1 on cloud VMs.** This is a second guard for the metadata service.

## Backups
These commands use the defaults: Postgres user `bunyaad`, database `bunyaad`.

Back up nightly, and keep copies off the machine:
```sh
docker compose exec -T db pg_dump -U bunyaad -Fc bunyaad > bunyaad-$(date +%F).dump
```

Restore into an empty database (stop the api and worker first). On a brand-new server, run `docker compose up -d` once beforehand, so the api creates the `bunyaad_app` role the dump's grants refer to:
```sh
docker compose stop api worker orchestrator
docker compose exec -T db dropdb -U bunyaad bunyaad && docker compose exec -T db createdb -U bunyaad bunyaad
docker compose exec -T db pg_restore -U bunyaad -d bunyaad < bunyaad-YYYY-MM-DD.dump
docker compose up -d
```

**Keep `.env` backed up separately and securely.** Without the same `MASTER_KEY`, the stored state, variables and tokens in a backup can't be read.

## Upgrades
`git pull && docker compose up -d --build`. Migrations are additive and run when the api starts. Take a backup first.

## Job network policy
- The host needs `br_netfilter` (`modprobe br_netfilter`); the firewall script refuses to install without it.
- `scripts/runner-firewall.sh` takes `JOBS SUBNET BRIDGE API_IP API_PORT` (defaults `172.29.0.128/25 172.29.0.0/24 bny-jobs0 172.29.0.2 8080`). If you change the compose network or the API port, change the systemd unit's arguments to match. `scripts/runner-firewall.sh --remove` takes it out.
- The job network has `enable_icc=false`. Jobs reach only the API IP on its port, DNS and the public internet; never another job, the host, private ranges or metadata.
- The orchestrator checks this from inside the job network (including a real peer listener) every `POLICY_RECHECK_SEC`. Any gap stops claims; `docker compose logs orchestrator` names the failing target.

## Cloud identities
Each environment takes two identities: a read-only one for plans and a write one for approved applies (AWS role ARNs, Azure client IDs, GCP service accounts). Bind trust to the OIDC subject including `:phase:plan` or `:phase:apply`; see `docs/CLOUD_IDENTITY.md`. Plans fail if only a write identity is set. OCI and DigitalOcean projects need a self-hosted agent.

## Scaling runs
Set `RUNNER_CONCURRENCY=4` in `.env` (job containers at once) and run `docker compose up -d`. Each job gets `JOB_CPUS`, `JOB_MEMORY`, `JOB_PIDS`, `JOB_DISK` and `RUN_TIMEOUT_MIN` (defaults: 1 CPU, 2g, 512, 2g, 60). A job that passes its deadline is stopped and its run is failed.

## Approvals
Applies and destroys produce a plan first. Production plans wait for an admin; another admin must approve when there is more than one. Plans expire after `PLAN_TTL_HOURS` (default 24). Any newer design version or any state change makes a plan invalid.

## Database roles
Migrations run as the owner in `DATABASE_URL`. The app always uses `bunyaad_app`, which is subject to row-level security. Every tenant table has FORCE RLS, but **superusers bypass RLS**. On a managed database, make the owner a non-superuser. With Docker Compose, the bundled Postgres user is a superuser, so the owner connection must be reserved for migrations and operators.

## Never
- **Don't set `RUNNER_MODE=local`** on a server. It runs customer code next to the database password, and production refuses it.
- **Don't commit `.env`.**
