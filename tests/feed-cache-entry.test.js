import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { D1Mock } from './helpers/d1_mock.js';
import * as repo from '../src/generators/core/repository.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('public feed cache is not replaced by admin no-store', () => {
  let db;

  beforeAll(() => {
    db = new D1Mock();
    const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => name.endsWith('.sql')).sort();
    for (const name of names) db.exec(fs.readFileSync(path.join(root, 'migrations', name), 'utf8'));
  });

  it('keeps max-age=30 and ETag on the composed app, and no-store on the admin API', async () => {
    const instance = await repo.createInstance(db, {
      providerType: 'instagram',
      instanceKey: 'jjlin',
      displayName: 'JJ',
      config: { configVersion: 1 },
      intervalMinutes: 1
    });
    await repo.saveItems(db, instance.id, [{
      itemKey: 'keep',
      canonicalId: 'keep-guid',
      title: 'Keep',
      link: 'https://www.instagram.com/p/keep/',
      rawImages: []
    }], 10);

    const env = { DB: db, ADMIN_TOKEN: 'test-admin-token' };
    const feed = await worker.fetch(new Request(`https://worker.local/feeds/${instance.id}.xml`), env);
    expect(feed.status).toBe(200);
    expect(feed.headers.get('Cache-Control')).toBe('public, max-age=30');
    expect(feed.headers.get('Cache-Control')).not.toContain('no-store');
    const etag = feed.headers.get('ETag');
    expect(etag).toMatch(/^W\//);
    expect(await feed.text()).toContain('keep-guid');

    const cached = await worker.fetch(new Request(`https://worker.local/feeds/${instance.id}.xml`, {
      headers: { 'If-None-Match': etag }
    }), env);
    expect(cached.status).toBe(304);
    expect(cached.headers.get('Cache-Control')).toBe('public, max-age=30');

    const admin = await worker.fetch(new Request('https://worker.local/api/generators'), env);
    expect(admin.status).toBe(401);
    expect(admin.headers.get('Cache-Control')).toBe('no-store');
  });
});
