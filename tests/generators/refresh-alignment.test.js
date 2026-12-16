import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { D1Mock } from '../helpers/d1_mock.js';
import { GeneratorRegistry } from '../../src/generators/registry.js';
import * as repo from '../../src/generators/core/repository.js';
import * as renderer from '../../src/generators/core/renderer.js';
import { GeneratorService } from '../../src/generators/core/service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function applyAllMigrations(db) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => name.endsWith('.sql')).sort();
  for (const name of names) {
    db.exec(fs.readFileSync(path.join(root, 'migrations', name), 'utf8'));
  }
}

describe('refresh uses the leased instance version', () => {
  let db;
  let service;

  beforeEach(() => {
    db = new D1Mock();
    applyAllMigrations(db);
    let mode = 'ok';
    const provider = {
      type: 'fake',
      displayName: 'Fake',
      defaultIntervalMinutes: 1,
      validateConfig: async (config) => config || {},
      fetchItems: async (instance) => {
        if (mode === 'edit') {
          await repo.updateInstance(db, instance.id, { intervalMinutes: 1440 });
          return { items: [{ itemKey: 'should-not-land', title: 'Nope' }] };
        }
        return { items: [{ itemKey: 'new-1', title: 'New' }] };
      },
      normalizeItem: async (raw) => raw,
      buildFeedMeta: async () => ({ title: 'Fake', link: 'https://example.com', description: '' }),
      setMode(next) { mode = next; }
    };
    service = new GeneratorService(new GeneratorRegistry([provider]), repo, renderer, {
      now: () => new Date('2026-07-14T04:00:00.000Z')
    });
  });

  it('uses the interval edited between the first read and the lease claim', async () => {
    const created = await service.create(db, 'fake', 'user', {}, 'Name');
    const result = await service.refresh(db, created.id, {
      beforeClaim: async () => {
        await repo.updateInstance(db, created.id, { intervalMinutes: 1440 });
      }
    });

    expect(result.itemCount).toBe(1);
    const updated = await repo.getInstance(db, created.id);
    expect(updated.intervalMinutes).toBe(1440);
    const delta = new Date(updated.nextRefreshAt).getTime() - new Date('2026-07-14T04:00:00.000Z').getTime();
    expect(delta).toBeGreaterThan(60 * 60 * 1000);
  });

  it('does not commit a refresh edited after the lease was taken', async () => {
    const created = await service.create(db, 'fake', 'late', {}, 'Name');
    await service.refresh(db, created.id);
    const before = await repo.getInstance(db, created.id);
    service.registry.get('fake').setMode('edit');

    await expect(service.refresh(db, created.id)).rejects.toThrow(/lease/i);
    expect((await repo.getInstance(db, created.id)).nextRefreshAt).toBe(before.nextRefreshAt);
    const updated = await repo.getInstance(db, created.id);
    expect(updated.intervalMinutes).toBe(1440);
    expect(updated.nextRefreshAt).not.toBeNull();
    const items = await repo.getItems(db, created.id, 10);
    expect(items.map(item => item.itemKey)).not.toContain('should-not-land');
  });
});
