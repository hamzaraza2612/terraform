# syntax=docker/dockerfile:1

# Stage 1: build index.html from src/ so the image always matches the source
FROM python:3.12-alpine AS build
WORKDIR /app
COPY src ./src
COPY tools ./tools
RUN python tools/build.py

# Stage 2: serve the single-page app with nginx running as a non-root user
FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/index.html /usr/share/nginx/html/index.html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
