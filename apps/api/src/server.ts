import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fstatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { checkSettings, report } from './preflight.js';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { config } from './config.js';
import { HttpError, identify } from './auth.js';
import { LimitError } from './plans.js';
import { migrate } from './migrate.js';
import { closeDb, q } from './db.js';
import authRoutes from './routes/auth.js';
import orgRoutes from './routes/orgs.js';
import projectRoutes, { variableRoutes } from './routes/projects.js';
import gitRoutes from './routes/git.js';
import pricingRoutes from './routes/pricing.js';
import billingRoutes from './routes/billing.js';
import runRoutes from './routes/runs.js';
import stateRoutes from './routes/state.js';
import oidcRoutes from './routes/oidc.js';
import agentRoutes from './routes/agent.js';
import runnerRoutes from './routes/runner.js';

export async function build(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: true, bodyLimit: 2 * 1024 * 1024 });

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        // the studio is one self-contained page with inline script/style; Paddle checkout loads from its CDN
        'script-src': ["'self'", "'unsafe-inline'", 'https://cdn.paddle.com'],
        'style-src': ["'self'", "'unsafe-inline'"],
        'font-src': ["'self'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'connect-src': ["'self'"],
        'frame-src': ['https://*.paddle.com'],
        'frame-ancestors': ["'self'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'", 'https://github.com'],
      },
    },
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: 600, timeWindow: '1 minute',
    keyGenerator: req => (req.headers.authorization ?? req.cookies?.bny_session ?? req.ip).slice(-40),
  });
  // Raw body for webhook signatures (Paddle signs the exact bytes).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    try { done(null, body.length ? JSON.parse(body as string) : {}); } catch (e) { (e as any).statusCode = 400; done(e as Error, undefined); }
  });
  app.addContentTypeParser(['application/octet-stream', 'text/plain'], { parseAs: 'buffer' }, (req, body, done) => done(null, body));

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'invalid_input', message: err.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    }
    if (err instanceof HttpError || err instanceof LimitError) {
      return reply.status(err.status).send({ error: (err as any).code, message: err.message });
    }
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.statusCode === 429 ? 'rate_limited' : 'bad_request', message: err.message });
    req.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong on our side. It has been logged.' });
  });

  app.get('/healthz', async () => ({ ok: true }));
  // The caller's public IP, so the server wizard can limit SSH to it. Behind the load balancer, req.ip is the client.
  app.get('/api/my-ip', async req => ({ ip: req.ip }));
  app.get('/readyz', async () => { await q('SELECT 1'); return { ok: true }; });

  await app.register(authRoutes);
  await app.register(orgRoutes);
  await app.register(projectRoutes);
  await app.register(variableRoutes);
  await app.register(gitRoutes);
  await app.register(pricingRoutes);
  await app.register(billingRoutes);
  await app.register(runRoutes);
  await app.register(stateRoutes);
  await app.register(oidcRoutes);
  await app.register(agentRoutes);
  await app.register(runnerRoutes);

  // The web app (single page). API routes above take priority.
  if (existsSync(config.webDir + 'index.html')) {
    await app.register(fstatic, { root: config.webDir, serve: false });
    app.get('/', (req, reply) => reply.header('cache-control', 'no-cache').sendFile('index.html'));
    // Self-hosted fonts (no third-party font CDN: nothing about visitors leaves our origin).
    app.get('/fonts/:file', (req, reply) => {
      const file = (req.params as any).file as string;
      if (!/^inter-(Regular|Medium|SemiBold|Bold)\.woff$/.test(file) || !existsSync(`${config.webDir}fonts/${file}`)) return reply.status(404).send('Not found');
      return reply.type('font/woff').sendFile(`fonts/${file}`, { maxAge: 31536000000, immutable: true });
    });
    // Terms, privacy and refund pages (Paddle checks these before approving the domain).
    app.get('/legal/:page', (req, reply) => {
      const page = (req.params as any).page as string;
      if (!['terms', 'privacy', 'refunds'].includes(page) || !existsSync(`${config.webDir}legal/${page}.html`)) return reply.status(404).send('Not found');
      return reply.header('cache-control', 'public, max-age=300').sendFile(`legal/${page}.html`);
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'not_found', message: 'No such endpoint' });
    if (existsSync(config.webDir + 'index.html')) return reply.header('cache-control', 'no-cache').sendFile('index.html');
    return reply.status(404).send('Not found');
  });
  void identify;
  return app;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  (async () => {
    await migrate();
    const app = await build();
    await app.listen({ port: config.port, host: '0.0.0.0' });
    // Say loudly at start what is not ready for real users (see npm run preflight).
    if (config.isProd) { const f = checkSettings().filter(x => x.level !== 'PASS'); if (f.length) report(f, m => app.log.warn(m)); }
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { await app.close(); await closeDb(); process.exit(0); });
  })().catch(e => { console.error(e); process.exit(1); });
}
