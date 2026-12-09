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
- **Port 8080 is bound to `127.0.0.1` by default** (`BIND_ADDRESS`), so plain HTTP is reachable only from the machine itself. Only set `BIND_ADDRESS=0.0.0.0` behind a firewall or load balancer that allows nothing else. Set `PUBLIC_URL=https://your-domain`.
- Check after setup: from another machine, `curl http://<server-ip>:8080/healthz` must fail, and `curl -I http://your-domain` must redirect to https.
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

## Upgrades and rollback
`git pull && docker compose up -d --build`. Migrations run when the api starts, each in its own transaction. Take a backup first.

**Migrations are forward-only.** Roll back the application, not the schema:
- **Application:** `git checkout <last good commit> && docker compose up -d --build`.
- **Older releases:** a release older than migration 006 does not know the run statuses `rejected` and `expired`.
- **Going further back:** restore the backup taken before the upgrade (above); anything written since then is lost.
- **Last resort:** don't remove migrations or edit `schema_migrations` by hand.

## Job network policy
- The host needs `br_netfilter` (`modprobe br_netfilter`); the firewall script refuses to install without it.
- Install it with `sudo ./scripts/install-runner-firewall.sh` (boot service). The settings live in `/etc/default/bunyaad-runner-firewall`: `JOBS SUBNET BRIDGE API_IP API_PORT`, defaults `172.29.0.128/25 172.29.0.0/24 bny-jobs0 172.29.0.2 8080`. Change them there if you change the compose network or the API port, then `sudo systemctl reload bunyaad-runner-firewall`.
- **Replacing the policy is make-before-break.** Re-running the script, reloading or restarting the unit, or restarting Docker builds a new chain, hooks it in front, then removes the old one. There is never a moment without a policy.
- **Stopping the unit does not remove the rules** (it has no `ExecStop`). To remove them: `sudo scripts/runner-firewall.sh --remove`. This is refused while job containers are running, or while Docker can't be asked; `--remove --stop-jobs` kills the jobs first.
- Job-to-job and job-to-private traffic is rejected whatever its connection state, so a connection that existed before the policy is cut on its next packet.
- The job network has `enable_icc=false`. Jobs reach only the API IP on its port, DNS and the public internet; never another job, the host, private ranges or metadata.
- **Three checks, all fail closed.** All three use a sentinel listener container (`bny-sentinel-*`) that stands in for another customer's job:
  - **Before claiming:** the orchestrator checks the policy before a claim (`POLICY_RECHECK_SEC`, default 15).
  - **Watchdog:** it re-checks every `POLICY_WATCH_SEC` (default 15). On any gap it stops claiming and kills every running job container; their runs fail with "the job network policy was lost".
  - **Inside each job:** the job's agent checks the policy before customer code starts (no run starts on a stale result) and every `JOB_POLICY_WATCH_SEC` (default 10) while it runs. On a gap it kills the customer processes, fails the run, and uploads no plan.

  `docker compose logs orchestrator` names the failing target.
- **Bounded window:** if someone with root on the host breaks the policy while jobs run, there is a short window before detection: at most one check interval plus the probe time (measured across local and CI runs: 4–21 s; slowest when the rules are flushed, because the probe must time out; `tests/runner_isolation.py` §9). The policy defends jobs from each other, not from the host's root user.
- **DNS:** jobs resolve names through Docker's resolver, which forwards from inside the job. If the host's upstream resolver has a private address (10/8, 172.16/12, 192.168/16, 169.254/16), the policy blocks it and the canary fails (no claims). Point Docker at a public resolver (`"dns"` in `/etc/docker/daemon.json`).

## Cloud identities
Each environment takes two identities: a read-only one for plans and a write one for approved applies (AWS role ARNs, Azure client IDs, GCP service accounts). Bind trust to the OIDC subject including `:phase:plan` or `:phase:apply`; see `docs/CLOUD_IDENTITY.md`. Plans fail if only a write identity is set. OCI and DigitalOcean projects need a self-hosted agent.

## Scaling runs
Set `RUNNER_CONCURRENCY=4` in `.env` (job containers at once) and run `docker compose up -d`. Each job gets `JOB_CPUS`, `JOB_MEMORY`, `JOB_PIDS`, `JOB_DISK` and `RUN_TIMEOUT_MIN` (defaults: 1 CPU, 2g, 512, 2g, 60). A job that passes its deadline is stopped and its run is failed.

## Approvals
Applies and destroys produce a plan first. Production plans wait for an admin; another admin must approve when there is more than one. Plans expire after `PLAN_TTL_HOURS` (default 24). Any newer design version or any state change makes a plan invalid.

## Database roles
Migrations run as the owner in `DATABASE_URL`. The app always uses `bunyaad_app`, which is subject to row-level security. Every tenant table has FORCE RLS, but **superusers bypass RLS**. On a managed database, make the owner a non-superuser. With Docker Compose, the bundled Postgres user is a superuser, so the owner connection must be reserved for migrations and operators.

## Managed apply (production)
With `NODE_ENV=production`, applies and destroys on Bunyaad's runners are refused (`managed_apply_disabled`), both at request time and when a runner claims them. Turn them on only after the cloud identities and the runner have been verified in real accounts (docs/LAUNCH.md S2, S3): set `MANAGED_APPLY=enabled-after-verification` and restart the api and worker. Plans, drift checks and self-hosted runners are not affected.

## Go-live check
`cd apps/api && npm run preflight` with the production settings loaded. Exit code 1 means not ready. `--no-db` checks the settings only and exits 2 when they pass: it is never a go-live result. The database part fails if any migration is missing, if any tenant table lacks RLS or FORCE RLS, or if a check cannot run. It also fails if `RUNNER_MODE=local` or `RUNNER_NETWORK_POLICY=off-unsafe-dev-only` is set; the orchestrator refuses the latter in production too. CI runs `tests/preflight_check.py`: broken or unsafe settings must give NOT READY, complete ones READY, and a migrated database must show all migrations applied and row-level security on.

## Never
- **Don't set `RUNNER_MODE=local`** on a server. It runs customer code next to the database password, and production refuses it.
- **Don't commit `.env`.**
