import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { D1Mock } from '../helpers/d1_mock.js';
import { GeneratorRegistry } from '../../src/generators/registry.js';
import * as repo from '../../src/generators/core/repository.js';
import * as renderer from '../../src/generators/core/renderer.js';
import { GeneratorService } from '../../src/generators/core/service.js';
import { runDueGenerators } from '../../src/generators/core/scheduler.js';
import { fetchProfile } from '../../src/generators/providers/instagram/fetcher.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_D1_FREE_WRITES_PER_DAY = 100_000;

function applyMigrations(db) {
  for (const file of [
    '0001_init.sql', '0002_fix_unique_constraint.sql', '0003_api_usage.sql',
    '0004_post_meta_and_crawl_status.sql', '0005_personal_info_hub.sql',
    '0006_rss_secondary_dedupe_indexes.sql', '0007_integrated_output_platform.sql',
    '0013_generator_lease_native_id.sql'
  ]) {
    db.exec(fs.readFileSync(path.join(root, 'migrations', file), 'utf8'));
  }
}

function makeProvider() {
  return {
    type: 'fixture_clock',
    displayName: 'Fixture clock',
    defaultIntervalMinutes: 1,
    validateConfig: async (config) => config,
    fetchItems: vi.fn(async () => ({
      items: [{ id: 'post-1', content: 'body', time: '2026-07-14T03:00:00Z' }]
    })),
    normalizeItem: async (raw) => ({
      itemKey: raw.id,
      canonicalId: raw.id,
      title: raw.content,
      descriptionHtml: `<p>${raw.content}</p>`,
      publishedAt: raw.time ? new Date(raw.time) : undefined,
      link: `https://example.test/${raw.id}`,
      rawImages: []
    }),
    buildFeedMeta: async () => ({ title: 'Fixture', link: 'https://example.test', description: 'fixture' })
  };
}

function harness() {
  const db = new D1Mock();
  applyMigrations(db);
  const clock = {
    currentTime: new Date('2026-07-14T04:00:00.000Z'),
    now() { return this.currentTime; }
  };
  const provider = makeProvider();
  const service = new GeneratorService(new GeneratorRegistry([provider]), repo, renderer, clock);
  return { db, clock, provider, service };
}

function instrument(db) {
  const measured = { reads: 0, writes: 0 };
  const original = db.prepare.bind(db);
  db.prepare = (sql) => {
    const kind = /^\s*(select|with)\b/i.test(sql)
      ? 'reads'
      : (/^\s*(insert|update|delete)\b/i.test(sql) ? 'writes' : null);
    const statement = original(sql);
    const originalBind = statement.bind.bind(statement);
    statement.bind = (...args) => {
      const bound = originalBind(...args);
      for (const method of ['run', 'all', 'first']) {
        if (typeof bound[method] !== 'function') continue;
        const originalMethod = bound[method].bind(bound);
        bound[method] = async (...methodArgs) => {
          if (kind) measured[kind] += 1;
          return originalMethod(...methodArgs);
        };
      }
      return bound;
    };
    return statement;
  };
  return measured;
}

describe('G02 review regressions', () => {
  it('G02-R01 keeps a 1 minute slot on the minute boundary across four ticks', async () => {
    const { db, clock, provider, service } = harness();
    await service.create(db, 'fixture_clock', 'minute', {}, 'Minute');
    provider.fetchItems.mockImplementation(async () => {
      clock.currentTime = new Date(clock.currentTime.getTime() + 250);
      return { items: [{ id: 'post-1', content: 'body', time: '2026-07-14T03:00:00Z' }] };
    });

    const attempts = [];
    for (let tick = 0; tick < 4; tick += 1) {
      clock.currentTime = new Date(Date.parse('2026-07-14T04:00:00.000Z') + tick * 60_000);
      const result = await runDueGenerators(db, service, { workerId: `tick-${tick}`, concurrency: 1 });
      attempts.push(result.attempted);
    }

    expect(attempts).toEqual([1, 1, 1, 1]);
    const row = await repo.getInstanceByKey(db, 'fixture_clock', 'minute');
    expect(row.nextRefreshAt).toBe('2026-07-14T04:04:00.000Z');
    expect(row.nextRefreshAt.endsWith('.000Z')).toBe(true);
  });

  it('G02-R01 keeps a 5 minute slot on the interval boundary', async () => {
    const { db, clock, provider, service } = harness();
    const instance = await service.create(db, 'fixture_clock', 'five', {}, 'Five');
    await repo.updateInstance(db, instance.id, { intervalMinutes: 5 });
    provider.fetchItems.mockImplementation(async () => {
      clock.currentTime = new Date(clock.currentTime.getTime() + 250);
      return { items: [{ id: 'post-1', content: 'body', time: '2026-07-14T03:00:00Z' }] };
    });

    const result = await runDueGenerators(db, service, { workerId: 'five', concurrency: 1 });
    expect(result.attempted).toBe(1);
    const row = await repo.getInstance(db, instance.id);
    expect(row.nextRefreshAt).toBe('2026-07-14T04:05:00.000Z');
  });

  it('G02-R01 does not burst missed slots when a tick is late', async () => {
    const { db, clock, provider, service } = harness();
    const instance = await service.create(db, 'fixture_clock', 'late', {}, 'Late');
    await repo.updateInstance(db, instance.id, { nextRefreshAt: '2026-07-14T04:00:00.000Z' });
    provider.fetchItems.mockImplementation(async () => {
      clock.currentTime = new Date(clock.currentTime.getTime() + 250);
      return { items: [{ id: 'post-1', content: 'body', time: '2026-07-14T03:00:00Z' }] };
    });

    clock.currentTime = new Date('2026-07-14T04:03:00.400Z');
    const late = await runDueGenerators(db, service, { workerId: 'late', concurrency: 1 });
    clock.currentTime = new Date('2026-07-14T04:03:00.400Z');
    const again = await runDueGenerators(db, service, { workerId: 'late-again', concurrency: 1 });

    expect(late.attempted).toBe(1);
    expect(again.attempted).toBe(0);
    expect(provider.fetchItems).toHaveBeenCalledTimes(1);
    expect((await repo.getInstance(db, instance.id)).nextRefreshAt).toBe('2026-07-14T04:04:00.000Z');
  });

  it('G02-R02 rejects a commit whose batch runs after the lease expired', async () => {
    const { db, clock, service } = harness();
    const instance = await service.create(db, 'fixture_clock', 'expire', {}, 'Expire');
    await repo.saveItems(db, instance.id, [
      { itemKey: 'old-a', canonicalId: 'old-a', title: 'a', rawImages: [], publishedAt: '2026-07-14T03:00:00.000Z' },
      { itemKey: 'old-b', canonicalId: 'old-b', title: 'b', rawImages: [], publishedAt: '2026-07-14T03:01:00.000Z' }
    ], 10);
    await repo.updateStatus(db, instance.id, {
      lastSuccessAt: '2026-07-14T03:30:00.000Z',
      lastResult: 'success',
      lastItemCount: 2
    });
    clock.currentTime = new Date('2026-07-14T04:01:00.000Z');
    const lease = await repo.claimLease(db, instance.id, {
      owner: 'worker-expire',
      nowIso: clock.currentTime.toISOString(),
      leaseUntil: '2026-07-14T04:01:30.000Z'
    });

    const originalBatch = db.batch.bind(db);
    db.batch = async (statements) => {
      clock.currentTime = new Date('2026-07-14T04:01:31.000Z');
      return originalBatch(statements);
    };

    const committed = await repo.commitRefresh(db, instance.id, {
      lease,
      nowIso: '2026-07-14T04:01:00.000Z',
      now: () => clock.currentTime,
      nextRefreshAt: new Date('2026-07-14T04:02:00.000Z'),
      retentionLimit: 1,
      items: [{ itemKey: 'new-post', canonicalId: 'new-post', title: 'new', rawImages: [], publishedAt: '2026-07-14T04:01:00.000Z' }],
      statusUpdates: {
        lastResult: 'success',
        lastSuccessAt: new Date('2026-07-14T04:01:31.000Z'),
        lastItemCount: 1,
        consecutiveFailures: 0,
        lastError: '',
        lastAttemptAt: new Date('2026-07-14T04:01:00.000Z'),
        lastDurationMs: 1
      }
    });

    expect(committed.committed).toBe(false);
    expect(committed.insertedCount).toBe(0);
    const items = await repo.getItems(db, instance.id, 10);
    expect(items.map(item => item.itemKey).sort()).toEqual(['old-a', 'old-b']);
    const status = await repo.getStatus(db, instance.id);
    expect(status.lastSuccessAt).toBe('2026-07-14T03:30:00.000Z');
    expect(status.lastResult).toBe('success');
    expect((await repo.getInstance(db, instance.id)).nextRefreshAt).toBeNull();
  });

  it('G02-R02 rejects a commit whose lease was taken over before the batch ran', async () => {
    const { db, clock, service } = harness();
    const instance = await service.create(db, 'fixture_clock', 'taken', {}, 'Taken');
    await repo.saveItems(db, instance.id, [
      { itemKey: 'old-a', canonicalId: 'old-a', title: 'a', rawImages: [], publishedAt: '2026-07-14T03:00:00.000Z' },
      { itemKey: 'old-b', canonicalId: 'old-b', title: 'b', rawImages: [], publishedAt: '2026-07-14T03:01:00.000Z' }
    ], 10);
    await repo.updateStatus(db, instance.id, {
      lastSuccessAt: '2026-07-14T03:30:00.000Z',
      lastResult: 'success'
    });
    const lease = await repo.claimLease(db, instance.id, {
      owner: 'worker-old',
      nowIso: '2026-07-14T04:00:00.000Z',
      leaseUntil: '2026-07-14T04:01:30.000Z',
      requireDue: false
    });
    const originalBatch = db.batch.bind(db);
    const originalPrepare = db.prepare.bind(db);
    db.batch = async (statements) => {
      await originalPrepare(
        `UPDATE generator_instances SET lease_owner = 'worker-new' WHERE id = ?`
      ).bind(instance.id).run();
      return originalBatch(statements);
    };

    const committed = await repo.commitRefresh(db, instance.id, {
      lease,
      nowIso: '2026-07-14T04:00:00.000Z',
      now: () => clock.currentTime,
      nextRefreshAt: new Date('2026-07-14T04:01:00.000Z'),
      retentionLimit: 1,
      items: [{ itemKey: 'stolen', canonicalId: 'stolen', title: 'stolen', rawImages: [] }],
      statusUpdates: {
        lastResult: 'success',
        lastSuccessAt: new Date('2026-07-14T04:00:30.000Z'),
        lastItemCount: 1,
        consecutiveFailures: 0,
        lastError: '',
        lastAttemptAt: new Date('2026-07-14T04:00:00.000Z'),
        lastDurationMs: 1
      }
    });

    expect(committed.committed).toBe(false);
    expect(committed.insertedCount).toBe(0);
    expect((await repo.getItems(db, instance.id, 10)).map(item => item.itemKey).sort()).toEqual(['old-a', 'old-b']);
    expect((await repo.getStatus(db, instance.id)).lastSuccessAt).toBe('2026-07-14T03:30:00.000Z');
    expect((await repo.getStatus(db, instance.id)).lastResult).toBe('success');
    expect((await repo.getInstance(db, instance.id)).leaseOwner).toBe('worker-new');
  });

  it('G02-R03 aborts slow sources so a healthy source does not wait for them', async () => {
    const { db, provider, service } = harness();
    for (const key of ['slow-a', 'slow-b', 'slow-c', 'healthy']) {
      await service.create(db, 'fixture_clock', key, {}, key);
    }
    const calls = [];
    provider.fetchItems.mockImplementation((instance, context) => {
      calls.push(instance.instanceKey);
      if (instance.instanceKey === 'healthy') {
        return Promise.resolve({
          items: [{ id: 'healthy-post', content: 'ok', time: '2026-07-14T03:00:00Z' }]
        });
      }
      return new Promise((resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (context.signal?.aborted) abort();
        else context.signal?.addEventListener('abort', abort, { once: true });
      });
    });

    const result = await runDueGenerators(db, service, {
      workerId: 'budget',
      concurrency: 3,
      sourceBudgetMs: 40,
      roundBudgetMs: 1000
    });

    expect(calls).toContain('healthy');
    expect(result.succeeded).toBe(1);
    expect(result.aborted).toBe(3);
    expect(result.budget).toMatchObject({ sourceBudgetMs: 40, roundBudgetMs: 1000 });
    const healthy = await repo.getInstanceByKey(db, 'fixture_clock', 'healthy');
    expect(await repo.getItems(db, healthy.id)).toHaveLength(1);
    const slow = await repo.getInstanceByKey(db, 'fixture_clock', 'slow-a');
    expect((await repo.getStatus(db, slow.id)).lastSuccessAt).toBeNull();
    expect(slow.nextRefreshAt).toBeNull();
  });

  it('G02-R03 stops 429 retries when the source budget aborts the request', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(() => Promise.resolve({
      ok: false,
      status: 429,
      headers: { get: () => null }
    }));
    const sleep = vi.fn(() => new Promise(() => {}));
    const timer = setTimeout(() => controller.abort(), 30);

    await expect(fetchProfile('jjlin', {
      fetch,
      sleep,
      getRandom: () => 0,
      signal: controller.signal
    })).rejects.toMatchObject({ name: 'AbortError' });
    clearTimeout(timer);

    expect(fetch.mock.calls.length).toBeLessThan(3);
    expect(sleep.mock.calls.length).toBeLessThan(2);
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
  });

  it('G02-R03 measures attempts, backlog, and D1 usage for 1, 5, and 10 sources', async () => {
    const samples = [];
    for (const count of [1, 5, 10]) {
      const { db, provider, service } = harness();
      const measured = instrument(db);
      for (let index = 0; index < count; index += 1) {
        await service.create(db, 'fixture_clock', `src-${index}`, {}, `Source ${index}`);
      }
      measured.reads = 0;
      measured.writes = 0;
      provider.fetchItems.mockResolvedValue({
        items: [{ id: 'post-1', content: 'body', time: '2026-07-14T03:00:00Z' }]
      });
      const result = await runDueGenerators(db, service, {
        workerId: `measure-${count}`,
        concurrency: 3,
        roundBudgetMs: 20_000,
        sourceBudgetMs: 8_000
      });
      samples.push({
        sources: count,
        attempted: result.attempted,
        backlog: result.backlog,
        succeeded: result.succeeded,
        reads: measured.reads,
        writes: measured.writes
      });
    }

    expect(samples).toEqual([
      { sources: 1, attempted: 1, backlog: 0, succeeded: 1, reads: 5, writes: 5 },
      { sources: 5, attempted: 5, backlog: 0, succeeded: 5, reads: 21, writes: 25 },
      { sources: 10, attempted: 10, backlog: 0, succeeded: 10, reads: 41, writes: 50 }
    ]);
    // SQL call counts on D1Mock. The extra read per source is the version check after claimLease.
    // These counts are SQL statement calls on D1Mock, not Cloudflare row reads/writes.
    // The free-plan 100,000 writes/day figure is only a ceiling check, not this measurement.
    expect(samples[2].writes).toBeLessThan(PUBLIC_D1_FREE_WRITES_PER_DAY);
  });

  it('G02-R03 does not start upstream when claiming the lease outlasts the round deadline', async () => {
    const { db, clock, provider, service } = harness();
    const repository = {
      ...repo,
      claimLease: async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return repo.claimLease(...args);
      }
    };
    const slowService = new GeneratorService(service.registry, repository, renderer, clock);
    const instance = await slowService.create(db, 'fixture_clock', 'slow-claim', {}, 'Slow claim');
    provider.fetchItems.mockClear();

    const result = await runDueGenerators(db, slowService, {
      workerId: 'slow-claim',
      concurrency: 1,
      roundBudgetMs: 80,
      sourceBudgetMs: 40
    });

    expect(provider.fetchItems).not.toHaveBeenCalled();
    expect(result.attempted).toBe(0);
    expect(result.succeeded).toBe(0);
    expect(result.deferred).toBe(1);
    expect(result.backlog).toBe(1);
    expect((await repo.getInstance(db, instance.id)).leaseOwner).toBeNull();
  });

  it('G02-R04 records bare, legitimate, and anomalous empties differently for manual and cron', async () => {
    const { db, clock, provider, service } = harness();
    const instance = await service.create(db, 'fixture_clock', 'empty', {}, 'Empty');
    await service.refresh(db, instance.id);
    const successAt = (await repo.getStatus(db, instance.id)).lastSuccessAt;
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);

    provider.fetchItems.mockResolvedValueOnce({ items: [] });
    clock.currentTime = new Date('2026-07-14T04:02:00.000Z');
    await expect(service.refresh(db, instance.id, { random: () => 0.5 })).rejects.toThrow(/unattested empty/);
    let status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('unattested_empty');
    expect(status.lastSuccessAt).toBe(successAt);
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);

    provider.fetchItems.mockResolvedValueOnce({ items: [], meta: { emptyClass: 'legitimate', emptyReason: 'no_posts' } });
    clock.currentTime = new Date('2026-07-14T04:04:00.000Z');
    await repo.updateInstance(db, instance.id, { nextRefreshAt: '2026-07-14T04:04:00.000Z' });
    const manual = await service.refresh(db, instance.id, { random: () => 0.5 });
    expect(manual.itemCount).toBe(0);
    status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('empty');
    expect(status.lastSuccessAt).toBe('2026-07-14T04:04:00.000Z');

    provider.fetchItems.mockResolvedValueOnce({ items: [], meta: { emptyReason: 'anomalous', emptyClass: 'anomalous' } });
    clock.currentTime = new Date('2026-07-14T04:06:00.000Z');
    const cron = await runDueGenerators(db, service, { workerId: 'empty-cron', concurrency: 1, random: () => 0.5 });
    expect(cron.succeeded).toBe(0);
    expect(cron.failed).toBe(1);
    status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('invalid_empty');
    expect(status.lastSuccessAt).toBe('2026-07-14T04:04:00.000Z');
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);
  });
});
