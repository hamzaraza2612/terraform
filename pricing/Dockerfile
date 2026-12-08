# syntax=docker/dockerfile:1
FROM python:3.12-alpine
WORKDIR /app
COPY sync.py catalog.json run.sh ./
RUN mkdir -p /data && chown 1000:1000 /data
USER 1000
VOLUME /data
CMD ["sh", "/app/run.sh"]
