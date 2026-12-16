import { Hono } from 'hono';
import { handleImageProxy, handleMediaProxy } from './proxy.js';
import { createGeneratorRouter } from './generators/core/routes.js';
import { GeneratorService } from './generators/core/service.js';
import * as generatorRepository from './generators/core/repository.js';
import * as generatorRenderer from './generators/core/renderer.js';
import { createGeneratorRegistry } from './generators/registry.js';
import { runDueGenerators } from './generators/core/scheduler.js';
import { logError, logInfo } from './log.js';
import { redactText } from './security/url.js';
import { createAdminRouter } from './admin/routes.js';
import adminPage from './admin/page.js';
import { adminStyle } from './admin/style.js';
import { adminScript } from './admin/client.js';

const app = new Hono();

const generatorRegistry = createGeneratorRegistry();
const generatorService = new GeneratorService(generatorRegistry, generatorRepository, generatorRenderer);

const adminRouter = createAdminRouter(generatorService);
const adminHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

app.get('/', c => c.text('Not Found', 404));
app.get('/admin', c => {
  c.header('Content-Type', 'text/html; charset=utf-8');
  for (const [key, value] of Object.entries(adminHeaders)) c.header(key, value);
  return c.body(adminPage);
});
app.get('/admin/app.css', c => {
  for (const [key, value] of Object.entries(adminHeaders)) c.header(key, value);
  return c.body(adminStyle, 200, { 'Content-Type': 'text/css; charset=utf-8' });
});
app.get('/admin/app.js', c => {
  for (const [key, value] of Object.entries(adminHeaders)) c.header(key, value);
  return c.body(adminScript, 200, { 'Content-Type': 'text/javascript; charset=utf-8' });
});

app.get('/img', handleImageProxy);
app.get('/media', handleMediaProxy);

app.route('/', adminRouter);
app.route('/', createGeneratorRouter(generatorService));

function parsePositiveInt(value, defaultValue) {
  const n = parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? n : defaultValue;
}

async function runWithIsolation(name, fn) {
  const startedAt = Date.now();
  try {
    const result = await fn();
    logInfo('scheduled.assembly_finished', { name, durationMs: Date.now() - startedAt });
    return { ok: true, result };
  } catch (err) {
    logError('scheduled.assembly_failed', {
      name,
      error: redactText(err?.message || String(err)),
      durationMs: Date.now() - startedAt
    });
    return { ok: false, error: redactText(err?.message || String(err)) };
  }
}

export default {
  fetch: app.fetch,

  async scheduled(event, env, ctx) {
    logInfo('scheduled.triggered', { cron: event.cron });

    const concurrency = parsePositiveInt(env.REFRESH_CONCURRENCY, 3);
    const scheduleOptions = {
      concurrency,
      retentionLimit: parsePositiveInt(env.CACHE_MAX_POSTS, 100),
      context: { db: env.DB, fetch: globalThis.fetch, crypto: globalThis.crypto }
    };
    if (env.REFRESH_PLATFORM_CONCURRENCY !== undefined && env.REFRESH_PLATFORM_CONCURRENCY !== '') {
      scheduleOptions.perPlatformConcurrency = parsePositiveInt(env.REFRESH_PLATFORM_CONCURRENCY, concurrency);
    }
    await runWithIsolation('generator', async () => {
      const result = await runDueGenerators(env.DB, generatorService, scheduleOptions);
      logInfo('scheduled.generator_summary', {
        attempted: result.attempted,
        succeeded: result.succeeded,
        failed: result.failed,
        rejected: result.rejected,
        aborted: result.aborted,
        deferred: result.deferred,
        backlog: result.backlog,
        inFlight: result.inFlight,
        claimed: result.claimed,
        skipCounts: result.skipCounts,
        concurrency: result.concurrency,
        budget: result.budget
      });
      return result;
    });
  }
};
