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

## Scaling runs
Set `RUNNER_CONCURRENCY=4` in `.env` (job containers at once) and run `docker compose up -d`. Each job gets `JOB_CPUS`, `JOB_MEMORY`, `JOB_PIDS`, `JOB_DISK` and `RUN_TIMEOUT_MIN` (defaults: 1 CPU, 2g, 512, 2g, 60). A job that passes its deadline is stopped and its run is failed.

## Approvals
Applies and destroys produce a plan first. Production plans wait for an admin; another admin must approve when there is more than one. Plans expire after `PLAN_TTL_HOURS` (default 24). Any newer design version or any state change makes a plan invalid.

## Database roles
Migrations run as the owner in `DATABASE_URL`. The app always uses `bunyaad_app`, which is subject to row-level security. Every tenant table has FORCE RLS, but **superusers bypass RLS**. On a managed database, make the owner a non-superuser. With Docker Compose, the bundled Postgres user is a superuser, so the owner connection must be reserved for migrations and operators.

## Never
- **Don't set `RUNNER_MODE=local`** on a server. It runs customer code next to the database password, and production refuses it.
- **Don't commit `.env`.**
