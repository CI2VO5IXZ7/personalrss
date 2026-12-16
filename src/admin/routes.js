import { Hono } from 'hono';
import { redactText } from '../security/url.js';
import {
  LeaseBusyError,
  LeaseLostError,
  ProviderFetchError,
  RefreshOutcomeError,
  FETCH_ERROR
} from '../generators/core/errors.js';

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

const SECRET_KEYS = new Set([
  'cookie', 'cookies', 'token', 'access_token', 'authorization', 'password',
  'secret', 'session', 'sessionid', 'api_key', 'credential', 'credentials'
]);

function parseId(value) {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function jsonError(c, error, status, code) {
  return c.json({
    error: redactText(error?.message || String(error)),
    code: code || error?.code || 'error'
  }, status);
}

function statusForError(error) {
  const message = error?.message || '';
  if (error instanceof LeaseBusyError || error?.code === 'lease_held' || error?.code === 'duplicate') {
    return { status: 409, code: error.code || 'conflict' };
  }
  if (error instanceof LeaseLostError) return { status: 409, code: 'lease_lost' };
  if (error instanceof ProviderFetchError && error.category === FETCH_ERROR.RATE_LIMITED) {
    return { status: 429, code: 'rate_limited' };
  }
  if (error instanceof RefreshOutcomeError) return { status: 409, code: error.code || 'refresh_failed' };
  if (message.startsWith('Instance not found:') || message.startsWith('Unsupported provider type:') || message.startsWith('Unsupported generator provider type:')) {
    return { status: 404, code: 'not_found' };
  }
  if (message.startsWith('Instance is not refreshable:')) return { status: 409, code: 'not_refreshable' };
  if (error?.code === 'unknown_field' || error?.code === 'public_access_unconfirmed' || error?.code === 'bad_request' || /invalid|required|exceeds|must be/i.test(message)) {
    return { status: 400, code: error.code || 'bad_request' };
  }
  return { status: 500, code: 'error' };
}

function hasSecretKey(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasSecretKey);
  return Object.entries(value).some(([key, child]) => SECRET_KEYS.has(key.toLowerCase()) || hasSecretKey(child));
}

function rejectCrossSite(c) {
  if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') return null;
  if (c.req.header('Sec-Fetch-Site') === 'cross-site') {
    return c.json({ error: 'Cross-site request rejected', code: 'cross_site' }, 403);
  }
  const origin = c.req.header('Origin');
  if (origin && origin !== new URL(c.req.url).origin) {
    return c.json({ error: 'Cross-site request rejected', code: 'cross_site' }, 403);
  }
  return null;
}

export function createAdminRouter(generatorService) {
  const router = new Hono();

  router.use('/api/*', async (c, next) => {
    const blocked = rejectCrossSite(c);
    if (blocked) {
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) blocked.headers.set(key, value);
      return blocked;
    }
    const adminToken = c.env?.ADMIN_TOKEN;
    if (!adminToken || c.req.header('Authorization') !== `Bearer ${adminToken}`) {
      const response = c.json({ error: 'Unauthorized', code: 'unauthorized' }, 401);
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(key, value);
      return response;
    }
    await next();
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) c.header(key, value);
  });

  router.get('/api/providers', (c) => {
    return c.json({ providers: generatorService.describeProviders() });
  });

  router.get('/api/generators', async (c) => {
    try {
      return c.json(await generatorService.listForAdmin(c.env.DB));
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.get('/api/generators/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid generator ID', code: 'bad_request' }, 400);
    try {
      const generator = await generatorService.get(c.env.DB, id);
      return generator
        ? c.json(generator)
        : c.json({ error: 'Generator not found', code: 'not_found' }, 404);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.get('/api/generators/:id/items', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid generator ID', code: 'bad_request' }, 400);
    try {
      const items = await generatorService.listStoredItems(c.env.DB, id, 20);
      return items
        ? c.json({ items })
        : c.json({ error: 'Generator not found', code: 'not_found' }, 404);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.post('/api/generators/validate', async (c) => {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body', code: 'bad_request' }, 400);
    }
    const { type, instanceKey, config } = body || {};
    if (typeof type !== 'string' || !type.trim() || typeof instanceKey !== 'string' || !instanceKey.trim()) {
      return c.json({ error: 'type and instanceKey are required', code: 'bad_request' }, 400);
    }
    if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config) || hasSecretKey(config))) {
      return c.json({ error: 'Invalid config', code: 'bad_request' }, 400);
    }
    try {
      const result = await generatorService.validateDraft(type, instanceKey, config || {}, {
        db: c.env.DB,
        fetch: globalThis.fetch,
        crypto: globalThis.crypto
      });
      return c.json(result);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status === 500 ? 400 : mapped.status, mapped.code);
    }
  });

  router.post('/api/generators', async (c) => {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body', code: 'bad_request' }, 400);
    }

    const { type, instanceKey, displayName, intervalMinutes, publicAccessConfirmed, config } = body || {};
    if (typeof type !== 'string' || !type.trim() || typeof instanceKey !== 'string' || !instanceKey.trim()) {
      return c.json({ error: 'type and instanceKey are required', code: 'bad_request' }, 400);
    }
    if (displayName !== undefined && typeof displayName !== 'string') {
      return c.json({ error: 'displayName must be a string', code: 'bad_request' }, 400);
    }
    if (publicAccessConfirmed !== true) {
      return c.json({
        error: '必须明确确认：任何拿到链接的人都可以访问这个公开 feed',
        code: 'public_access_unconfirmed'
      }, 400);
    }
    if (intervalMinutes !== undefined && (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440)) {
      return c.json({ error: 'intervalMinutes must be an integer from 1 to 1440', code: 'bad_request' }, 400);
    }
    if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config) || hasSecretKey(config))) {
      return c.json({ error: 'Invalid config', code: 'bad_request' }, 400);
    }
    if (hasSecretKey(body)) {
      return c.json({ error: 'Refusing credential fields', code: 'bad_request' }, 400);
    }

    try {
      const generator = await generatorService.create(
        c.env.DB,
        type,
        instanceKey,
        { ...(config || {}), publicAccessConfirmed: true },
        displayName || '',
        intervalMinutes === undefined ? {} : { intervalMinutes }
      );
      return c.json(generator, 201);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.patch('/api/generators/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid generator ID', code: 'bad_request' }, 400);
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body', code: 'bad_request' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Invalid JSON body', code: 'bad_request' }, 400);
    }
    const allowedKeys = new Set(['displayName', 'intervalMinutes', 'config']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return c.json({ error: `Unknown field: ${key}`, code: 'unknown_field' }, 400);
      }
    }
    if (hasSecretKey(body)) return c.json({ error: 'Refusing credential fields', code: 'bad_request' }, 400);
    const { displayName, intervalMinutes, config } = body;
    if (displayName !== undefined && typeof displayName !== 'string') {
      return c.json({ error: 'displayName must be a string', code: 'bad_request' }, 400);
    }
    if (intervalMinutes !== undefined && (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440)) {
      return c.json({ error: 'intervalMinutes must be an integer from 1 to 1440', code: 'bad_request' }, 400);
    }
    try {
      const updated = await generatorService.updateSettings(c.env.DB, id, { displayName, intervalMinutes, config });
      return updated
        ? c.json(updated)
        : c.json({ error: 'Generator not found', code: 'not_found' }, 404);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.post('/api/generators/:id/refresh', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid generator ID', code: 'bad_request' }, 400);

    try {
      const result = await generatorService.refresh(c.env.DB, id, {
        retentionLimit: positiveInt(c.env.CACHE_MAX_POSTS, 100),
        context: { db: c.env.DB, fetch: globalThis.fetch, crypto: globalThis.crypto }
      });
      if (!result || result.ok === false) {
        return c.json({ error: 'Refresh did not succeed', code: 'refresh_failed' }, 409);
      }
      return c.json(result);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.post('/api/generators/:id/pause', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid generator ID', code: 'bad_request' }, 400);
    try {
      const updated = await generatorService.pause(c.env.DB, id);
      return updated ? c.json({ success: true }) : c.json({ error: 'Generator not found', code: 'not_found' }, 404);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.post('/api/generators/:id/resume', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid generator ID', code: 'bad_request' }, 400);
    try {
      const updated = await generatorService.resume(c.env.DB, id);
      return updated ? c.json({ success: true }) : c.json({ error: 'Generator not found', code: 'not_found' }, 404);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.delete('/api/generators/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid generator ID', code: 'bad_request' }, 400);
    try {
      const removed = await generatorService.remove(c.env.DB, id);
      return removed ? c.json({ success: true }) : c.json({ error: 'Generator not found', code: 'not_found' }, 404);
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  router.get('/api/status', async (c) => {
    try {
      const overview = await generatorService.listForAdmin(c.env.DB);
      return c.json({ generators: overview.summary.total, summary: overview.summary });
    } catch (error) {
      const mapped = statusForError(error);
      return jsonError(c, error, mapped.status, mapped.code);
    }
  });

  return router;
}
