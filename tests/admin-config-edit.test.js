import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { D1Mock } from './helpers/d1_mock.js';
import { GeneratorRegistry } from '../src/generators/registry.js';
import * as repo from '../src/generators/core/repository.js';
import * as renderer from '../src/generators/core/renderer.js';
import { GeneratorService } from '../src/generators/core/service.js';
import { createAdminRouter } from '../src/admin/routes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function applyAllMigrations(db) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => name.endsWith('.sql')).sort();
  for (const name of names) db.exec(fs.readFileSync(path.join(root, 'migrations', name), 'utf8'));
}

function provider() {
  return {
    type: 'fixture_topic',
    displayName: '合成来源',
    defaultIntervalMinutes: 17,
    allowedConfigKeys: ['topic', 'publicAccessConfirmed'],
    adminFields: [
      { key: 'instanceKey', label: '合成账号', required: true, editable: false },
      { key: 'topic', label: '主题', required: true, config: true }
    ],
    validateConfig(config) {
      if (config?.topic !== 'alpha' && config?.topic !== 'beta') {
        throw new Error('Invalid topic');
      }
      return config;
    },
    fetchItems: async () => ({ meta: { source: 'fixture' } }),
    normalizeItem: async (raw) => raw,
    buildFeedMeta: async () => ({ title: 'Fixture', link: 'https://example.com', description: '' })
  };
}

describe('editable provider config', () => {
  let db;
  let service;

  beforeEach(async () => {
    db = new D1Mock();
    applyAllMigrations(db);
    service = new GeneratorService(new GeneratorRegistry([provider()]), repo, renderer, {
      now: () => new Date('2026-07-14T04:00:00.000Z')
    });
  });

  it('stores a validated edit and rejects an invalid value without changing the row', async () => {
    const created = await service.create(db, 'fixture_topic', 'acct', { topic: 'alpha' }, 'Name', {
      intervalMinutes: 17
    });
    const saved = await service.updateSettings(db, created.id, { config: { topic: 'beta' } });
    expect(saved.config.topic).toBe('beta');

    await expect(service.updateSettings(db, created.id, { config: { topic: 'nope' } }))
      .rejects.toThrow('Invalid topic');
    expect((await repo.getInstance(db, created.id)).config.topic).toBe('beta');
  });

  it('does not report a preview without an items array as success', async () => {
    await expect(service.validateDraft('fixture_topic', 'acct', { topic: 'alpha' }, { db }))
      .rejects.toThrow(/items array/);
    expect(await repo.listInstances(db)).toEqual([]);

    const router = createAdminRouter(service);
    const response = await router.fetch(new Request('https://worker.local/api/generators/validate', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'fixture_topic', instanceKey: 'acct', config: { topic: 'alpha' } })
    }), { DB: db, ADMIN_TOKEN: 'test-admin-token' });
    expect(response.status).toBe(400);
    expect((await response.json()).ok).toBeUndefined();
  });
});
