#!/bin/sh
# Refresh prices now, then every PRICING_INTERVAL_HOURS (default 24).
set -u
H="${PRICING_INTERVAL_HOURS:-24}"
while true; do
  python /app/sync.py --out /data/prices.json || echo "price sync failed; keeping the last good file"
  sleep $((H * 3600))
done
