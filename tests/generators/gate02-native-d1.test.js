import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import * as repo from '../../src/generators/core/repository.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function sqlStatements(sql) {
  const withoutComments = sql
    .split('\n')
    .map(line => {
      const comment = line.indexOf('--');
      return comment === -1 ? line : line.slice(0, comment);
    })
    .join('\n');
  return withoutComments
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
}

async function applyMigrations(db) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => name.endsWith('.sql')).sort();
  for (const name of names) {
    const sql = fs.readFileSync(path.join(root, 'migrations', name), 'utf8');
    for (const statement of sqlStatements(sql)) {
      if (/^(begin|commit|rollback)\b/i.test(statement)) continue;
      await db.prepare(statement).run();
    }
  }
}

async function seed(db, instanceKey) {
  const instance = await repo.createInstance(db, {
    providerType: 'fixture_native',
    instanceKey,
    displayName: instanceKey,
    config: { configVersion: 1 },
    intervalMinutes: 1
  });
  await repo.saveItems(db, instance.id, [
    { itemKey: 'old-a', canonicalId: 'old-a', title: 'a', rawImages: [], publishedAt: '2026-07-14T03:00:00.000Z' },
    { itemKey: 'old-b', canonicalId: 'old-b', title: 'b', rawImages: [], publishedAt: '2026-07-14T03:01:00.000Z' }
  ], 10);
  await repo.updateStatus(db, instance.id, {
    lastSuccessAt: '2026-07-14T03:30:00.000Z',
    lastResult: 'success',
    lastItemCount: 2
  });
  return instance;
}

function commitArgs(instanceId, lease, title) {
  return {
    lease,
    nowIso: new Date().toISOString(),
    nextRefreshAt: new Date(Date.now() + 60_000),
    retentionLimit: 1,
    items: [{
      itemKey: title,
      canonicalId: title,
      title,
      rawImages: [],
      publishedAt: '2026-07-14T04:01:00.000Z'
    }],
    statusUpdates: {
      lastResult: 'success',
      lastSuccessAt: new Date(),
      lastItemCount: 1,
      consecutiveFailures: 0,
      lastError: '',
      lastAttemptAt: new Date(),
      lastDurationMs: 1
    }
  };
}

describe('G02-R02 native D1 batch lease clock', () => {
  let mf;
  let db;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { async fetch() { return new Response("ok") } }',
      d1Databases: ['DB']
    });
    db = await mf.getD1Database('DB');
    await applyMigrations(db);
  }, 30_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  it('commits when the database clock is still inside the lease', async () => {
    const instance = await seed(db, 'native-valid');
    const lease = await repo.claimLease(db, instance.id, {
      owner: 'native-valid-owner',
      nowIso: new Date().toISOString(),
      leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      requireDue: false
    });

    const committed = await repo.commitRefresh(db, instance.id, commitArgs(instance.id, lease, 'fresh-valid'));

    expect(committed.committed).toBe(true);
    expect(committed.insertedCount).toBe(1);
    const items = await repo.getItems(db, instance.id, 10);
    expect(items.map(item => item.itemKey)).toContain('fresh-valid');
    expect((await repo.getStatus(db, instance.id)).lastResult).toBe('success');
  });

  it('does not write a refresh that is still in flight after pause', async () => {
    const instance = await seed(db, 'native-pause-race');
    const lease = await repo.claimLease(db, instance.id, {
      owner: 'native-pause-owner',
      nowIso: new Date().toISOString(),
      leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      requireDue: false
    });

    expect(await repo.updateInstance(db, instance.id, { status: 'paused' })).toBe(true);
    const committed = await repo.commitRefresh(db, instance.id, commitArgs(instance.id, lease, 'stale-after-pause'));

    expect(committed.committed).toBe(false);
    expect(committed.insertedCount).toBe(0);
    const items = await repo.getItems(db, instance.id, 10);
    expect(items.map(item => item.itemKey)).toEqual(['old-b', 'old-a']);
    expect((await repo.getInstance(db, instance.id)).status).toBe('paused');
    expect((await repo.getStatus(db, instance.id)).lastSuccessAt).toBe('2026-07-14T03:30:00.000Z');
  });

  it('rejects an expired lease that nobody else took over', async () => {
    const instance = await seed(db, 'native-expired');
    const lease = await repo.claimLease(db, instance.id, {
      owner: 'native-expired-owner',
      nowIso: new Date().toISOString(),
      leaseUntil: new Date(Date.now() - 5_000).toISOString(),
      requireDue: false
    });
    expect(lease.owner).toBe('native-expired-owner');

    const committed = await repo.commitRefresh(db, instance.id, commitArgs(instance.id, lease, 'should-not-land'));

    expect(committed.committed).toBe(false);
    expect(committed.insertedCount).toBe(0);
    const items = await repo.getItems(db, instance.id, 10);
    expect(items.map(item => item.itemKey).sort()).toEqual(['old-a', 'old-b']);
    const status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('success');
    expect(status.lastSuccessAt).toBe('2026-07-14T03:30:00.000Z');
    expect(status.lastItemCount).toBe(2);
  });

  it('rolls back every write when the lease expires during the batch', async () => {
    const instance = await seed(db, 'native-mid-batch');
    const before = await repo.getItems(db, instance.id, 200);
    const lease = await repo.claimLease(db, instance.id, {
      owner: 'native-mid-owner',
      nowIso: new Date().toISOString(),
      leaseUntil: new Date(Date.now() + 15).toISOString(),
      requireDue: false
    });
    const items = Array.from({ length: 120 }, (_, index) => ({
      itemKey: `mid-${index}`,
      canonicalId: `mid-${index}`,
      title: 'm'.repeat(8000),
      rawImages: [],
      publishedAt: '2026-07-14T04:01:00.000Z'
    }));

    const committed = await repo.commitRefresh(db, instance.id, {
      lease,
      nowIso: new Date().toISOString(),
      nextRefreshAt: new Date(Date.now() + 60_000),
      retentionLimit: 200,
      items,
      statusUpdates: {
        lastResult: 'success',
        lastSuccessAt: new Date(),
        lastItemCount: items.length,
        consecutiveFailures: 0,
        lastError: '',
        lastAttemptAt: new Date(),
        lastDurationMs: 1
      }
    });

    const after = await repo.getItems(db, instance.id, 200);
    expect(committed.committed).toBe(false);
    expect(committed.insertedCount).toBe(0);
    expect(after.map(item => item.itemKey).sort()).toEqual(before.map(item => item.itemKey).sort());
    const status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('success');
    expect(status.lastSuccessAt).toBe('2026-07-14T03:30:00.000Z');
    expect((await repo.getInstance(db, instance.id)).nextRefreshAt).toBeNull();
  });

  it('rejects a lease that another owner already took', async () => {
    const instance = await seed(db, 'native-taken');
    const lease = await repo.claimLease(db, instance.id, {
      owner: 'native-old-owner',
      nowIso: new Date().toISOString(),
      leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      requireDue: false
    });
    await db.prepare(
      `UPDATE generator_instances SET lease_owner = ? WHERE id = ?`
    ).bind('native-new-owner', instance.id).run();

    const committed = await repo.commitRefresh(db, instance.id, commitArgs(instance.id, lease, 'should-not-land'));

    expect(committed.committed).toBe(false);
    expect(committed.insertedCount).toBe(0);
    expect((await repo.getItems(db, instance.id, 10)).map(item => item.itemKey).sort()).toEqual(['old-a', 'old-b']);
    const status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('success');
    expect(status.lastSuccessAt).toBe('2026-07-14T03:30:00.000Z');
    expect((await repo.getInstance(db, instance.id)).leaseOwner).toBe('native-new-owner');
  });
});
