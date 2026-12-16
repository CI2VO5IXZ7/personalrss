import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminRouter } from '../src/admin/routes.js';
import { RefreshOutcomeError, FETCH_ERROR } from '../src/generators/core/errors.js';

describe('Admin API', () => {
  let generatorService;
  let router;
  let db;
  let env;

  function request(path, options = {}) {
    const headers = new Headers(options.headers);
    headers.set('Authorization', 'Bearer test-admin-token');
    return router.fetch(new Request(`https://worker.local${path}`, { ...options, headers }), env);
  }

  beforeEach(() => {
    db = {};
    env = { DB: db, ADMIN_TOKEN: 'test-admin-token', CACHE_MAX_POSTS: '25' };
    generatorService = {
      list: vi.fn(),
      listForAdmin: vi.fn(),
      describeProviders: vi.fn(() => []),
      create: vi.fn(),
      refresh: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      remove: vi.fn(),
      get: vi.fn(),
      updateSettings: vi.fn(),
      listStoredItems: vi.fn(),
      validateDraft: vi.fn()
    };
    router = createAdminRouter(generatorService);
  });

  it('rejects missing and mismatched Bearer tokens', async () => {
    const missing = await router.fetch(new Request('https://worker.local/api/generators'), env);
    const mismatched = await router.fetch(new Request('https://worker.local/api/generators', {
      headers: { Authorization: 'Bearer wrong-token' }
    }), env);

    expect(missing.status).toBe(401);
    expect(mismatched.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'Unauthorized', code: 'unauthorized' });
    expect(generatorService.list).not.toHaveBeenCalled();
  });

  it('rejects requests when ADMIN_TOKEN is not configured', async () => {
    const response = await router.fetch(new Request('https://worker.local/api/generators', {
      headers: { Authorization: 'Bearer undefined' }
    }), { DB: db });

    expect(response.status).toBe(401);
    expect(generatorService.list).not.toHaveBeenCalled();
  });

  it('lists generator instances', async () => {
    const payload = {
      generators: [{ id: 1, providerType: 'instagram', instanceKey: 'example', status: 'active' }],
      summary: { active: 1, paused: 0, attention: 0, total: 1 }
    };
    generatorService.listForAdmin.mockResolvedValue(payload);

    const response = await request('/api/generators');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(generatorService.listForAdmin).toHaveBeenCalledWith(db);
  });

  it('creates a generator from the JSON body', async () => {
    const created = { id: 2, providerType: 'instagram', instanceKey: 'jjlin', displayName: 'JJ Lin', status: 'active' };
    generatorService.create.mockResolvedValue(created);

    const response = await request('/api/generators', {
      method: 'POST',
      body: JSON.stringify({
        type: 'instagram',
        instanceKey: 'jjlin',
        displayName: 'JJ Lin',
        publicAccessConfirmed: true
      })
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(created);
    expect(generatorService.create).toHaveBeenCalledWith(
      db,
      'instagram',
      'jjlin',
      { publicAccessConfirmed: true },
      'JJ Lin',
      {}
    );
  });

  it('refuses to create a public feed without explicit confirmation', async () => {
    const response = await request('/api/generators', {
      method: 'POST',
      body: JSON.stringify({ type: 'instagram', instanceKey: 'jjlin', displayName: 'JJ Lin' })
    });

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('public_access_unconfirmed');
    expect(generatorService.create).not.toHaveBeenCalled();
  });

  it('rejects cross-site writes', async () => {
    const response = await request('/api/generators', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
      body: JSON.stringify({ type: 'instagram', instanceKey: 'jjlin', publicAccessConfirmed: true })
    });

    expect(response.status).toBe(403);
    expect(generatorService.create).not.toHaveBeenCalled();
  });

  it('validates the create body', async () => {
    const response = await request('/api/generators', {
      method: 'POST',
      body: JSON.stringify({ type: 'instagram' })
    });

    expect(response.status).toBe(400);
    expect(generatorService.create).not.toHaveBeenCalled();
  });

  it('refreshes a generator with Worker context and retention settings', async () => {
    generatorService.refresh.mockResolvedValue({ itemCount: 3, newCount: 1 });

    const response = await request('/api/generators/7/refresh', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ itemCount: 3, newCount: 1 });
    expect(generatorService.refresh).toHaveBeenCalledWith(db, 7, {
      retentionLimit: 25,
      context: { db, fetch: globalThis.fetch, crypto: globalThis.crypto }
    });
  });

  it('pauses a generator', async () => {
    generatorService.pause.mockResolvedValue(true);

    const response = await request('/api/generators/3/pause', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(generatorService.pause).toHaveBeenCalledWith(db, 3);
  });

  it('resumes a generator', async () => {
    generatorService.resume.mockResolvedValue(true);

    const response = await request('/api/generators/3/resume', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(generatorService.resume).toHaveBeenCalledWith(db, 3);
  });

  it('deletes a generator', async () => {
    generatorService.remove.mockResolvedValue(true);

    const response = await request('/api/generators/3', { method: 'DELETE' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(generatorService.remove).toHaveBeenCalledWith(db, 3);
  });

  it('returns 404 when refreshing an unsupported provider', async () => {
    generatorService.refresh.mockRejectedValue(new Error('Unsupported provider type: stock'));

    const response = await request('/api/generators/4/refresh', { method: 'POST' });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Unsupported provider type: stock', code: 'not_found' });
  });

  it('returns 404 when a lifecycle operation does not find the generator', async () => {
    generatorService.pause.mockResolvedValue(false);

    const response = await request('/api/generators/99/pause', { method: 'POST' });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Generator not found', code: 'not_found' });
  });

  it('returns the total generator count', async () => {
    generatorService.listForAdmin.mockResolvedValue({
      generators: [{ id: 1 }, { id: 2 }, { id: 3 }],
      summary: { total: 3, active: 3, paused: 0, attention: 0 }
    });

    const response = await request('/api/status');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      generators: 3,
      summary: { total: 3, active: 3, paused: 0, attention: 0 }
    });
    expect(generatorService.listForAdmin).toHaveBeenCalledWith(db);
  });

  it('rejects unknown fields when editing a generator', async () => {
    const response = await request('/api/generators/3', {
      method: 'PATCH',
      body: JSON.stringify({ displayName: 'Renamed', unexpected: true })
    });

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('unknown_field');
    expect(generatorService.updateSettings).not.toHaveBeenCalled();
  });

  it('does not report an anomalous preview as success', async () => {
    generatorService.validateDraft.mockRejectedValue(new RefreshOutcomeError('anomalous empty result', {
      category: FETCH_ERROR.ANOMALOUS_EMPTY
    }));

    const response = await request('/api/generators/validate', {
      method: 'POST',
      body: JSON.stringify({ type: 'instagram', instanceKey: 'jjlin' })
    });

    expect(response.status).toBe(409);
    expect((await response.json()).ok).toBeUndefined();
  });

  it('rejects invalid generator IDs before calling the service', async () => {
    const response = await request('/api/generators/not-a-number/refresh', { method: 'POST' });

    expect(response.status).toBe(400);
    expect(generatorService.refresh).not.toHaveBeenCalled();
  });
});
