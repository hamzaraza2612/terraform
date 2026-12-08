import type { FastifyInstance } from 'fastify';
import { readFile, stat } from 'node:fs/promises';
import { config } from '../config.js';
import { one } from '../db.js';

// Live list prices written daily by the pricing service (pricing/sync.py). Shared by all tenants.
let cache: { mtime: number; body: any } | undefined;

let dbCache: { at: number; body: any } | undefined;
export async function prices(): Promise<any | null> {
  if (dbCache && Date.now() - dbCache.at < 300e3) return dbCache.body;
  const row = await one('SELECT body FROM price_snapshots ORDER BY id DESC LIMIT 1').catch(() => undefined);
  if (row) { dbCache = { at: Date.now(), body: row.body }; return row.body; }
  try {
    const s = await stat(config.pricesFile);
    if (!cache || cache.mtime !== s.mtimeMs) cache = { mtime: s.mtimeMs, body: JSON.parse(await readFile(config.pricesFile, 'utf8')) };
    return cache.body;
  } catch { return null; }
}

export default async function routes(app: FastifyInstance) {
  // Same file the static app reads as data/prices.json; served here so the app works behind the API too.
  const handler = async (req: any, reply: any) => {
    const p = await prices();
    if (!p) return reply.status(404).send({ error: 'not_found', message: 'Price sync has not run yet' });
    reply.header('cache-control', 'public, max-age=300');
    return p;
  };
  app.get('/api/prices', handler);
  app.get('/data/prices.json', handler);
}
