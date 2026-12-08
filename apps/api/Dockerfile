# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f apps/api/Dockerfile --target app .
# Targets: app (API + web), worker (job runner + price sync), runner (one-run task for ECS).

FROM python:3.12-alpine AS web
WORKDIR /app
COPY src ./src
COPY tools ./tools
RUN python tools/build.py

FROM node:22-alpine AS build
WORKDIR /app/apps/api
COPY apps/api/package.json apps/api/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/api/tsconfig.json ./
COPY apps/api/src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine AS app
ENV NODE_ENV=production PORT=8080 WEB_DIR=/app/web/
WORKDIR /app/apps/api
COPY --from=build /app/apps/api/node_modules ./node_modules
COPY --from=build /app/apps/api/dist ./dist
COPY apps/api/package.json ./
COPY apps/api/migrations ./migrations
COPY --from=web /app/index.html /app/web/index.html
COPY legal /app/web/legal
COPY fonts /app/web/fonts
# CA bundle for TLS to Amazon RDS (used when DB_SSL_CA points at it)
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s CMD wget -qO /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/server.js"]

FROM app AS worker
USER root
ARG TOFU_VERSION=1.10.7
ARG TARGETARCH=amd64
RUN apk add --no-cache python3 git ca-certificates openssh-client \
 && wget -qO /tmp/tofu.zip "https://github.com/opentofu/opentofu/releases/download/v${TOFU_VERSION}/tofu_${TOFU_VERSION}_linux_${TARGETARCH}.zip" \
 && unzip -o /tmp/tofu.zip tofu -d /usr/local/bin && rm /tmp/tofu.zip && tofu version
COPY pricing /app/pricing
ENV PRICING_SCRIPT=/app/pricing/sync.py RUNNER_MODE=pool RUNNER_WORKDIR=/tmp/runs
USER node
HEALTHCHECK NONE
CMD ["node", "dist/worker.js"]

# One run per container: ECS task, or a job container started by the orchestrator (docker compose).
# The agent starts as root (the platform drops every capability except CHOWN, SETUID, SETGID, KILL),
# keeps the run token to itself and runs OpenTofu, providers and provisioners as uid 1000 ("node").
FROM worker AS runner
USER root
ENV JOB_CONTAINER=1
CMD ["node", "dist/runner-task.js"]

# Trusted orchestrator (docker compose): needs the Docker CLI and socket; runs no customer code.
FROM app AS orchestrator
USER root
RUN apk add --no-cache docker-cli
CMD ["node", "dist/runner-orchestrator.js"]
