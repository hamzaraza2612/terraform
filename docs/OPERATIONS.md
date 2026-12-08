# Running Bunyaad with Docker Compose

## First start
```sh
./scripts/setup-env.sh          # writes .env with fresh secrets (never overwrites; adds new settings)
docker compose up -d --build    # db, api, worker, runner
docker compose exec api node dist/preflight.js   # what is still missing, in plain words
```

## HTTPS
- **Put a reverse proxy in front.** Caddy, nginx or a cloud load balancer terminates TLS and forwards to `127.0.0.1:8080`.
- **In `.env`:** set `BIND_ADDRESS=127.0.0.1` (so port 8080 is reachable only from the machine itself) and `PUBLIC_URL=https://your-domain`.
- **Headers:** the proxy must pass `Host`; the app checks the `Origin` header against it.
- **Postgres and the runner are never published.** Postgres sits on an internal network, and the runner can reach only the API.

## Backups
These commands use the defaults: Postgres user `bunyaad`, database `bunyaad`.

Back up nightly, and keep copies off the machine:
```sh
docker compose exec -T db pg_dump -U bunyaad -Fc bunyaad > bunyaad-$(date +%F).dump
```

Restore into an empty database (stop the api and worker first). On a brand-new server, run `docker compose up -d` once beforehand, so the api creates the `bunyaad_app` role the dump's grants refer to:
```sh
docker compose stop api worker runner
docker compose exec -T db dropdb -U bunyaad bunyaad && docker compose exec -T db createdb -U bunyaad bunyaad
docker compose exec -T db pg_restore -U bunyaad -d bunyaad < bunyaad-YYYY-MM-DD.dump
docker compose up -d
```

**Keep `.env` backed up separately and securely.** Without the same `MASTER_KEY`, the stored state, variables and tokens in a backup can't be read.

## Upgrades
`git pull && docker compose up -d --build`. Migrations are additive and run when the api starts. Take a backup first.

## Scaling runs
Set `RUNNER_REPLICAS=3` in `.env` and run `docker compose up -d`. Each runner takes one run at a time.

## Never
- **Don't set `RUNNER_MODE=local`** on a server. It runs customer code next to the database password, and production refuses it.
- **Don't commit `.env`.**
