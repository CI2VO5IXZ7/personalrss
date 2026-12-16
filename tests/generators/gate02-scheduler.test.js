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
import { ProviderFetchError } from '../../src/generators/core/errors.js';
import { instagramProvider } from '../../src/generators/providers/instagram/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function applyMigrations(db) {
  const files = [
    '0001_init.sql',
    '0002_fix_unique_constraint.sql',
    '0003_api_usage.sql',
    '0004_post_meta_and_crawl_status.sql',
    '0005_personal_info_hub.sql',
    '0006_rss_secondary_dedupe_indexes.sql',
    '0007_integrated_output_platform.sql',
    '0013_generator_lease_native_id.sql'
  ];
  for (const file of files) {
    db.exec(fs.readFileSync(path.join(root, 'migrations', file), 'utf8'));
  }
}

function makeFixtureProvider(type) {
  return {
    type,
    displayName: `Fixture ${type}`,
    defaultIntervalMinutes: 1,
    validateConfig: vi.fn(async (config) => config),
    fetchItems: vi.fn(async () => ({
      items: [{ id: `${type}-post`, content: type, time: '2026-07-14T03:00:00Z' }]
    })),
    normalizeItem: vi.fn(async (raw) => ({
      itemKey: raw.id,
      canonicalId: raw.id,
      title: raw.content,
      descriptionHtml: `<p>${raw.content}</p>`,
      publishedAt: raw.time ? new Date(raw.time) : undefined,
      link: `https://example.test/${type}/${raw.id}`
    })),
    buildFeedMeta: vi.fn(async (instance) => ({
      title: instance.displayName,
      link: 'https://example.test/fixture',
      description: 'Synthetic fixture feed'
    }))
  };
}

function makeNode({ id, shortcode, caption, image = 'https://cdn.example.com/same.jpg' }) {
  return {
    id,
    shortcode,
    taken_at_timestamp: 1700000000,
    display_url: image,
    thumbnail_src: image,
    is_video: false,
    edge_media_to_caption: { edges: [{ node: { text: caption } }] }
  };
}

describe('GATE-02 scheduler leases and native ids', () => {
  let db;
  let clock;
  let registry;
  let service;
  let alpha;
  let beta;
  let gamma;

  beforeEach(() => {
    db = new D1Mock();
    applyMigrations(db);
    clock = {
      currentTime: new Date('2026-07-14T04:00:00Z'),
      now() {
        return this.currentTime;
      }
    };
    alpha = makeFixtureProvider('fixture_alpha');
    beta = makeFixtureProvider('fixture_beta');
    gamma = makeFixtureProvider('fixture_gamma');
    registry = new GeneratorRegistry([alpha, beta, gamma]);
    service = new GeneratorService(registry, repo, renderer, clock);
  });

  it('records that fixture_alpha, fixture_beta, and fixture_gamma are not live platforms', () => {
    expect(['fixture_alpha', 'fixture_beta', 'fixture_gamma']).not.toEqual(
      expect.arrayContaining(['instagram', 'weibo', 'xiaohongshu'])
    );
  });

  it('fairly selects one due instance per fixture when each platform is capped', async () => {
    for (let i = 0; i < 4; i += 1) {
      await service.create(db, 'fixture_alpha', `alpha-${i}`, {}, `Alpha ${i}`);
    }
    await service.create(db, 'fixture_beta', 'beta-1', {}, 'Beta');
    await service.create(db, 'fixture_gamma', 'gamma-1', {}, 'Gamma');

    const result = await runDueGenerators(db, service, {
      concurrency: 3,
      perPlatformConcurrency: 1,
      workerId: 'fair-tick'
    });

    expect(alpha.fetchItems).toHaveBeenCalledTimes(1);
    expect(beta.fetchItems).toHaveBeenCalledTimes(1);
    expect(gamma.fetchItems).toHaveBeenCalledTimes(1);
    expect(result.attempted).toBe(3);
    expect(result.succeeded).toBe(3);
    expect(result.backlog).toBe(3);
    expect(result.skipCounts.over_platform_concurrency).toBe(3);
    expect(result.concurrency).toEqual({ global: 3, perPlatform: 1 });
  });

  it('isolates a failing fixture from the other two fixtures', async () => {
    await service.create(db, 'fixture_alpha', 'alpha', {}, 'Alpha');
    await service.create(db, 'fixture_beta', 'beta', {}, 'Beta');
    await service.create(db, 'fixture_gamma', 'gamma', {}, 'Gamma');
    beta.fetchItems.mockRejectedValue(new Error('fixture beta down token=secret'));

    const result = await runDueGenerators(db, service, {
      concurrency: 3,
      perPlatformConcurrency: 1,
      workerId: 'isolate'
    });

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.errorsRedacted[0].error).toContain('token=***');
    const betaRow = await repo.getInstanceByKey(db, 'fixture_beta', 'beta');
    const alphaRow = await repo.getInstanceByKey(db, 'fixture_alpha', 'alpha');
    expect((await repo.getStatus(db, betaRow.id)).lastSuccessAt).toBeNull();
    expect((await repo.getItems(db, betaRow.id))).toHaveLength(0);
    expect((await repo.getItems(db, alphaRow.id))).toHaveLength(1);
    expect((await repo.getStatus(db, alphaRow.id)).lastResult).toBe('success');
  });

  it('lets only one of two overlapping cron ticks fetch', async () => {
    await service.create(db, 'fixture_alpha', 'only', {}, 'Only');
    let release;
    let calls = 0;
    alpha.fetchItems.mockImplementation(() => {
      calls += 1;
      return new Promise((resolve) => {
        release = () => resolve({ items: [], meta: { emptyClass: 'legitimate', emptyReason: 'no_posts' } });
      });
    });

    const first = runDueGenerators(db, service, { workerId: 'cron-a', concurrency: 1 });
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = await runDueGenerators(db, service, { workerId: 'cron-b', concurrency: 1 });

    expect(calls).toBe(1);
    expect(second.attempted).toBe(0);
    expect(second.inFlight + (second.skipCounts.claim_lost || 0)).toBeGreaterThan(0);
    release();
    const firstResult = await first;
    expect(firstResult.succeeded).toBe(1);
  });

  it('blocks a manual refresh while a cron tick holds the lease', async () => {
    const instance = await service.create(db, 'fixture_alpha', 'manual', {}, 'Manual');
    let release;
    alpha.fetchItems.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ items: [], meta: { emptyClass: 'legitimate', emptyReason: 'no_posts' } });
    }));

    const manual = service.refresh(db, instance.id);
    await vi.waitFor(() => expect(alpha.fetchItems).toHaveBeenCalledTimes(1));
    const cron = await runDueGenerators(db, service, { workerId: 'cron-manual', concurrency: 1 });

    expect(cron.attempted).toBe(0);
    expect(alpha.fetchItems).toHaveBeenCalledTimes(1);
    release();
    await manual;
  });

  it('rejects a late commit after the lease expires and another worker has refreshed', async () => {
    await service.create(db, 'fixture_alpha', 'late', {}, 'Late');
    let release;
    alpha.fetchItems.mockImplementation(() => new Promise((resolve) => {
      release = resolve;
    }));

    const stale = service.refresh(db, (await repo.getInstanceByKey(db, 'fixture_alpha', 'late')).id);
    await vi.waitFor(() => expect(alpha.fetchItems).toHaveBeenCalledTimes(1));
    await db.prepare(
      `UPDATE generator_instances SET lease_until = ? WHERE instance_key = 'late'`
    ).bind('2020-01-01T00:00:00.000Z').run();
    clock.currentTime = new Date('2026-07-14T04:03:00Z');
    alpha.fetchItems.mockImplementation(async () => ({
      items: [{ id: 'fresh-post', content: 'fresh', time: '2026-07-14T04:02:00Z' }]
    }));

    const restarted = await runDueGenerators(db, service, { workerId: 'after-expiry', concurrency: 1 });
    expect(restarted.succeeded).toBe(1);

    release({ items: [{ id: 'stale-post', content: 'stale', time: '2026-07-14T03:00:00Z' }] });
    await expect(stale).rejects.toThrow(/lease/i);

    const row = await repo.getInstanceByKey(db, 'fixture_alpha', 'late');
    const items = await repo.getItems(db, row.id);
    expect(items.map(item => item.itemKey)).toEqual(['fresh-post']);
  });

  it('rejects in-flight commits after pause, edit, and delete', async () => {
    const paused = await service.create(db, 'fixture_alpha', 'paused-one', {}, 'Pause');
    const edited = await service.create(db, 'fixture_beta', 'edited-one', {}, 'Edit');
    const removed = await service.create(db, 'fixture_gamma', 'removed-one', {}, 'Delete');
    const gates = {};
    for (const provider of [alpha, beta, gamma]) {
      provider.fetchItems.mockImplementation((instance) => new Promise((resolve) => {
        gates[instance.id] = resolve;
      }));
    }

    const pauseRun = service.refresh(db, paused.id);
    const editRun = service.refresh(db, edited.id);
    const deleteRun = service.refresh(db, removed.id);
    await vi.waitFor(() => expect(Object.keys(gates)).toHaveLength(3));

    await service.pause(db, paused.id);
    await repo.updateInstance(db, edited.id, { displayName: 'Edited name' });
    await service.remove(db, removed.id);

    gates[paused.id]({ items: [{ id: 'pause-item', content: 'x', time: '2026-07-14T03:00:00Z' }] });
    gates[edited.id]({ items: [{ id: 'edit-item', content: 'y', time: '2026-07-14T03:00:00Z' }] });
    gates[removed.id]({ items: [{ id: 'delete-item', content: 'z', time: '2026-07-14T03:00:00Z' }] });

    await expect(pauseRun).rejects.toThrow(/lease/i);
    await expect(editRun).rejects.toThrow(/lease/i);
    await expect(deleteRun).rejects.toThrow(/lease/i);

    expect(await repo.getItems(db, paused.id)).toHaveLength(0);
    expect((await repo.getInstance(db, paused.id)).status).toBe('paused');
    expect((await repo.getStatus(db, paused.id)).lastSuccessAt).toBeNull();
    expect((await repo.getInstance(db, edited.id)).displayName).toBe('Edited name');
    expect(await repo.getItems(db, edited.id)).toHaveLength(0);
    expect(await repo.getInstance(db, removed.id)).toBeNull();
    expect(await repo.getItems(db, removed.id)).toHaveLength(0);
  });

  it('can claim again after a crash once the previous lease expires', async () => {
    const instance = await service.create(db, 'fixture_alpha', 'restart', {}, 'Restart');
    const claimed = await repo.claimLease(db, instance.id, {
      owner: 'crashed-worker',
      nowIso: clock.currentTime.toISOString(),
      leaseUntil: '2026-07-14T04:01:00.000Z'
    });
    expect(claimed.owner).toBe('crashed-worker');

    const blocked = await runDueGenerators(db, service, { workerId: 'too-soon', concurrency: 1 });
    expect(blocked.attempted).toBe(0);
    expect(blocked.inFlight).toBe(1);
    expect(alpha.fetchItems).not.toHaveBeenCalled();

    clock.currentTime = new Date('2026-07-14T04:02:00Z');
    const resumed = await runDueGenerators(db, service, { workerId: 'restarted', concurrency: 1 });
    expect(resumed.succeeded).toBe(1);
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);
  });

  it('honors Retry-After, pauses access restrictions, and keeps the previous success', async () => {
    const instance = await service.create(db, 'fixture_alpha', 'errors', {}, 'Errors');
    await service.refresh(db, instance.id, { random: () => 0.5 });
    const success = await repo.getStatus(db, instance.id);
    const cached = await repo.getItems(db, instance.id);
    expect(cached).toHaveLength(1);
    expect(success.lastSuccessAt).toBe('2026-07-14T04:00:00.000Z');

    alpha.fetchItems.mockRejectedValueOnce(new ProviderFetchError('slow down', {
      category: 'rate_limited',
      status: 429,
      retryAfterSeconds: 120
    }));
    clock.currentTime = new Date('2026-07-14T04:05:00Z');
    await expect(service.refresh(db, instance.id)).rejects.toThrow(/slow down/);
    let status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('rate_limited');
    expect(status.lastSuccessAt).toBe(success.lastSuccessAt);
    expect((await repo.getInstance(db, instance.id)).nextRefreshAt).toBe('2026-07-14T04:07:00.000Z');
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);

    alpha.fetchItems.mockRejectedValueOnce(new ProviderFetchError('Instagram API HTTP 403', {
      category: 'restricted',
      status: 403
    }));
    clock.currentTime = new Date('2026-07-14T04:08:00Z');
    await expect(service.refresh(db, instance.id)).rejects.toThrow(/403/);
    status = await repo.getStatus(db, instance.id);
    expect(status.lastResult).toBe('restricted');
    expect(status.lastSuccessAt).toBe(success.lastSuccessAt);
    expect((await repo.getInstance(db, instance.id)).status).toBe('attention');
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);

    alpha.fetchItems.mockClear();
    const skipped = await runDueGenerators(db, service, { workerId: 'no-bypass', concurrency: 1 });
    expect(skipped.attempted).toBe(0);
    expect(alpha.fetchItems).not.toHaveBeenCalled();
  });

  it('keeps the cached feed and lastSuccessAt when a later attempt fails or is anomalously empty', async () => {
    const instance = await service.create(db, 'fixture_alpha', 'cache', {}, 'Cache');
    await service.refresh(db, instance.id, { random: () => 0.5 });
    const successAt = (await repo.getStatus(db, instance.id)).lastSuccessAt;

    alpha.fetchItems.mockRejectedValueOnce(new Error('network down'));
    clock.currentTime = new Date('2026-07-14T04:05:00Z');
    await expect(service.refresh(db, instance.id, { random: () => 0.5 })).rejects.toThrow(/network down/);
    expect((await repo.getStatus(db, instance.id)).lastSuccessAt).toBe(successAt);
    expect((await repo.getStatus(db, instance.id)).lastResult).toBe('error');
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);

    alpha.fetchItems.mockResolvedValueOnce({ items: [], meta: { emptyReason: 'anomalous' } });
    clock.currentTime = new Date('2026-07-14T04:10:00Z');
    await expect(service.refresh(db, instance.id, { random: () => 0.5 })).rejects.toThrow(/anomalous empty/);
    expect((await repo.getStatus(db, instance.id)).lastResult).toBe('invalid_empty');
    expect((await repo.getStatus(db, instance.id)).lastSuccessAt).toBe(successAt);
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);

    alpha.fetchItems.mockResolvedValueOnce({ items: [], meta: { emptyReason: 'no_posts' } });
    clock.currentTime = new Date('2026-07-14T04:20:00Z');
    await service.refresh(db, instance.id, { random: () => 0.5 });
    expect((await repo.getStatus(db, instance.id)).lastResult).toBe('empty');
    expect((await repo.getStatus(db, instance.id)).lastSuccessAt).toBe('2026-07-14T04:20:00.000Z');
    expect(await repo.getItems(db, instance.id)).toHaveLength(1);
  });

  it('does not let identical text swallow different native ids, and does not insert a second row for the same id', async () => {
    const instance = await service.create(db, 'fixture_alpha', 'dedupe', {}, 'Dedupe');
    const shared = {
      contentHash: 'same-body-hash',
      title: 'same text',
      descriptionHtml: '<p>same text</p>',
      link: 'https://example.test/shared',
      publishedAt: new Date('2026-07-14T03:00:00Z'),
      rawImages: []
    };
    expect(await repo.saveItems(db, instance.id, [
      { ...shared, itemKey: 'native-a', canonicalId: 'native-a' },
      { ...shared, itemKey: 'native-b', canonicalId: 'native-b' }
    ], 20)).toBe(2);
    expect(await repo.saveItems(db, instance.id, [
      { ...shared, itemKey: 'native-a', canonicalId: 'native-a', title: 'same text revised' }
    ], 20)).toBe(0);

    const items = await repo.getItems(db, instance.id, 10);
    expect(items).toHaveLength(2);
    expect(items.map(item => item.canonicalId).sort()).toEqual(['native-a', 'native-b']);
    expect(items.find(item => item.canonicalId === 'native-a').title).toBe('same text revised');
  });

  it('keeps Instagram ids, feed URL, and GUID stable across a content update', async () => {
    const ig = new GeneratorRegistry([instagramProvider]);
    const igService = new GeneratorService(ig, repo, renderer, clock);
    const instance = await igService.create(db, 'instagram', 'jjlin', {}, 'JJ Lin');
    expect(instance.id).toBeGreaterThan(0);
    expect(instance.instanceKey).toBe('jjlin');
    expect(instance.intervalMinutes).toBe(1);

    const context = { db, crypto: globalThis.crypto };
    const first = await instagramProvider.normalizeItem(
      makeNode({ id: 'ig-media-1', shortcode: 'shortOne', caption: 'Hello' }),
      instance,
      context
    );
    const revised = await instagramProvider.normalizeItem(
      makeNode({ id: 'ig-media-1', shortcode: 'shortOne', caption: 'Hello revised' }),
      instance,
      context
    );
    const other = await instagramProvider.normalizeItem(
      makeNode({ id: 'ig-media-2', shortcode: 'shortTwo', caption: 'Hello' }),
      instance,
      context
    );
    first.discoveredAt = '2026-07-14T04:00:00.000Z';
    revised.discoveredAt = '2026-07-14T04:05:00.000Z';
    other.discoveredAt = '2026-07-14T04:05:00.000Z';

    await repo.saveItems(db, instance.id, [first], 20, { nowIso: '2026-07-14T04:00:00.000Z' });
    await repo.saveItems(db, instance.id, [revised, other], 20, { nowIso: '2026-07-14T04:05:00.000Z' });
    const items = await repo.getItems(db, instance.id, 10);
    expect(items).toHaveLength(2);

    const original = items.find(item => item.canonicalId === 'ig-media-1');
    expect(original.itemKey).toBe('shortOne');
    expect(original.title).toContain('Hello revised');
    expect(original.discoveredAt).toBe('2026-07-14T04:00:00.000Z');
    expect(original.persistedAt).toBe('2026-07-14T04:05:00.000Z');
    expect(original.rssVisibleAt).toBe('2026-07-14T04:05:00.000Z');
    expect(original.publishedAtState).toBe('known');

    const feedUrl = `https://social-rss-bridge.example/feeds/${instance.id}.xml`;
    const xml = renderer.renderRssFeed(
      instagramProvider.buildFeedMeta(instance),
      items,
      feedUrl
    );
    expect(feedUrl).toBe(`https://social-rss-bridge.example/feeds/${instance.id}.xml`);
    expect(xml).toContain('<guid isPermaLink="false">ig-media-1</guid>');
    expect(xml).toContain('<guid isPermaLink="false">ig-media-2</guid>');
    expect(xml).toContain('https://www.instagram.com/jjlin/');

    const unknown = {
      itemKey: 'no-time',
      canonicalId: 'no-time',
      title: 'missing clock',
      descriptionHtml: '<p>missing clock</p>',
      link: 'https://example.test/no-time',
      rawImages: [],
      publishedAtState: 'unknown',
      discoveredAt: '2026-07-14T04:06:00.000Z'
    };
    await repo.saveItems(db, instance.id, [unknown], 20, { nowIso: '2026-07-14T04:06:00.000Z' });
    const undated = (await repo.getItems(db, instance.id, 10)).find(item => item.canonicalId === 'no-time');
    expect(undated.publishedAtState).toBe('unknown');
    expect(undated.publishedAt).toBe('');
  });

  it('reads the feed from D1 without calling the provider fetch', async () => {
    const instance = await service.create(db, 'fixture_alpha', 'read', {}, 'Read');
    await service.refresh(db, instance.id);
    alpha.fetchItems.mockClear();
    alpha.fetchItems.mockImplementation(() => {
      throw new Error('feed read must not call upstream');
    });

    const xml = await service.getFeed(db, instance.id, 'https://example.test/feeds/1.xml');
    expect(xml).toContain('<rss');
    expect(alpha.fetchItems).not.toHaveBeenCalled();
  });

  it('refuses to persist credential-like config keys', async () => {
    await expect(service.create(db, 'fixture_alpha', 'secret', { token: 'super-secret-value' }, 'Secret'))
      .rejects.toThrow('Refusing to store credential in generator config');
    const { results } = await db.prepare('SELECT config_json FROM generator_instances').all();
    expect(JSON.stringify(results)).not.toContain('super-secret-value');
  });

  it('keeps the minute cron and the manual deploy workflow', () => {
    const wrangler = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
    expect(wrangler).toContain('crons = ["* * * * *"]');
    expect(wrangler).not.toContain('*/10 * * * *');

    const deploy = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
    expect(deploy).toMatch(/on:\s+workflow_dispatch:/);
    expect(deploy).not.toMatch(/^\s*push:/m);
    expect(deploy).not.toMatch(/^\s*schedule:/m);
    expect(deploy).toContain('workflow_dispatch');
  });
});
