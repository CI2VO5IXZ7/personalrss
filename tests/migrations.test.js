import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { renderRssFeed } from '../src/generators/core/renderer.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(root, 'migrations');

function readMigration(name) {
  return fs.readFileSync(path.join(migrationsDir, name), 'utf8');
}

function applyMigrations(db, names) {
  for (const name of names) db.exec(readMigration(name));
}

function rssEntryIndexes(db) {
  return db.prepare(
    `SELECT name, sql FROM sqlite_master
     WHERE type = 'index' AND tbl_name = 'rss_entries'
     ORDER BY name`
  ).all();
}

const through0005 = [
  '0001_init.sql',
  '0002_fix_unique_constraint.sql',
  '0003_api_usage.sql',
  '0004_post_meta_and_crawl_status.sql',
  '0005_personal_info_hub.sql'
];

const secondaryIndexNames = [
  'idx_rss_entries_subscription_content_hash_unique',
  'idx_rss_entries_subscription_link_unique'
];

describe('RSS secondary dedupe index migrations', () => {
  it('keeps the committed 0005 migration free of later RSS dedupe indexes', () => {
    const migration0005 = readMigration('0005_personal_info_hub.sql');

    for (const indexName of secondaryIndexNames) {
      expect(migration0005).not.toContain(indexName);
    }
  });

  it('applies all migrations to a fresh database with partial unique indexes', () => {
    const db = new DatabaseSync(':memory:');
    const migrations = [...through0005, '0006_rss_secondary_dedupe_indexes.sql'];

    applyMigrations(db, migrations);

    const indexes = rssEntryIndexes(db).filter(({ name }) => secondaryIndexNames.includes(name));
    expect(indexes.map(({ name }) => name)).toEqual(secondaryIndexNames);
    expect(indexes.find(({ name }) => name.endsWith('link_unique')).sql).toContain("WHERE link <> ''");
    expect(indexes.find(({ name }) => name.endsWith('content_hash_unique')).sql).toContain("WHERE content_hash <> ''");
  });

  it('deduplicates an already-0005 database before adding indexes and is safe to reapply', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, through0005);
    expect(rssEntryIndexes(db).map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(secondaryIndexNames)
    );

    db.exec(`
      INSERT INTO rss_subscriptions (id, feed_url, feed_url_redacted)
      VALUES (1, 'https://example.com/one.xml', 'one'),
             (2, 'https://example.com/two.xml', 'two');

      INSERT INTO rss_entries (id, subscription_id, entry_key, link, content_hash)
      VALUES (1, 1, 'oldest-link', 'https://example.com/shared', 'hash-link-oldest'),
             (2, 1, 'newer-link', 'https://example.com/shared', 'hash-link-newer'),
             (3, 1, 'oldest-hash', 'https://example.com/hash-oldest', 'shared-hash'),
             (4, 1, 'newer-hash', 'https://example.com/hash-newer', 'shared-hash'),
             (5, 1, 'empty-fields-one', '', ''),
             (6, 1, 'empty-fields-two', '', ''),
             (7, 2, 'other-subscription', 'https://example.com/shared', 'shared-hash');
    `);

    const migration0006 = readMigration('0006_rss_secondary_dedupe_indexes.sql');
    db.exec(migration0006);

    expect(db.prepare('SELECT id FROM rss_entries ORDER BY id').all()).toEqual([
      { id: 1 },
      { id: 3 },
      { id: 5 },
      { id: 6 },
      { id: 7 }
    ]);
    expect(rssEntryIndexes(db).map(({ name }) => name)).toEqual(
      expect.arrayContaining(secondaryIndexNames)
    );

    expect(() => db.exec(`
      INSERT INTO rss_entries (subscription_id, entry_key, link, content_hash)
      VALUES (1, 'duplicate-link-after-upgrade', 'https://example.com/shared', 'new-hash');
    `)).toThrow(/UNIQUE constraint failed: rss_entries\.subscription_id, rss_entries\.link/);
    expect(() => db.exec(`
      INSERT INTO rss_entries (subscription_id, entry_key, link, content_hash)
      VALUES (1, 'duplicate-hash-after-upgrade', 'https://example.com/new', 'shared-hash');
    `)).toThrow(/UNIQUE constraint failed: rss_entries\.subscription_id, rss_entries\.content_hash/);

    db.exec(migration0006);
    expect(db.prepare('SELECT id FROM rss_entries ORDER BY id').all()).toEqual([
      { id: 1 },
      { id: 3 },
      { id: 5 },
      { id: 6 },
      { id: 7 }
    ]);
  });
});

describe('Generator and Integrated Output Platform migrations (0007)', () => {
  const migrations0007 = [
    '0001_init.sql',
    '0002_fix_unique_constraint.sql',
    '0003_api_usage.sql',
    '0004_post_meta_and_crawl_status.sql',
    '0005_personal_info_hub.sql',
    '0006_rss_secondary_dedupe_indexes.sql',
    '0007_integrated_output_platform.sql'
  ];

  it('applies all migrations to a fresh database successfully', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, migrations0007);

    // Verify tables exist
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    expect(tables).toContain('generator_instances');
    expect(tables).toContain('generator_items');
    expect(tables).toContain('generator_status');
    expect(tables).toContain('accounts');
    expect(tables).toContain('posts_cache');
    expect(tables).toContain('crawl_status');

    // Verify indexes exist
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(r => r.name);
    expect(indexes).toContain('idx_generator_instances_active_due');
    expect(indexes).toContain('idx_generator_items_published');
    expect(indexes).toContain('idx_generator_items_canonical_unique');
    expect(indexes).toContain('idx_generator_items_content_hash_unique');
  });

  it('preserves existing tables and data when upgrading from 0006 to 0007', () => {
    const db = new DatabaseSync(':memory:');
    const migrations0006 = migrations0007.slice(0, -1);
    applyMigrations(db, migrations0006);

    // Insert legacy data
    db.exec(`
      INSERT INTO accounts (platform, user_id, display_name) VALUES ('ig', 'test_user', 'Test Display');
      INSERT INTO posts_cache (platform, user_id, post_id, canonical_id, date, link, image, description)
      VALUES ('ig', 'test_user', 'post123', 'post123', '2026-07-14T03:00:00Z', 'https://inst.com/123', 'https://inst.com/img.jpg', 'hello');
      INSERT INTO crawl_status (platform, user_id, consecutive_failures) VALUES ('ig', 'test_user', 0);

      INSERT INTO tracker_rules (provider_type, target_key, target_config_json, condition_type, condition_value, status, arm_version)
      VALUES ('stock', 'AAPL', '{"gte": 150}', 'price', 150.0, 'active', 1);
      INSERT INTO tracker_events (rule_id, event_type, value, observed_at, source)
      VALUES (1, 'price', 155.5, '2026-07-14T03:00:00Z', 'source');

      INSERT INTO rss_subscriptions (feed_url, feed_url_redacted) VALUES ('https://rss.com/feed', 'feed');
      INSERT INTO rss_entries (subscription_id, entry_key, link, content_hash) VALUES (1, 'key1', 'https://rss.com/1', 'hash1');

      INSERT INTO notification_queue (kind, dedupe_key, payload_json, status)
      VALUES ('rss', 'dedupe-pending', '{"msg":"test-pending"}', 'pending'),
             ('rss', 'dedupe-processing', '{"msg":"test-processing"}', 'processing'),
             ('rss', 'dedupe-failed', '{"msg":"test-failed"}', 'failed'),
             ('rss', 'dedupe-dead', '{"msg":"test-dead"}', 'dead'),
             ('rss', 'dedupe-sent', '{"msg":"test-sent"}', 'sent');
      INSERT INTO bot_sessions (chat_id, flow, step, data_json) VALUES ('12345', 'setup', 'step1', '{"step":1}');
      INSERT INTO daily_usage (usage_date, usage_type, count) VALUES ('2026-07-14', 'api', 5);
    `);

    // Verify they exist before migration 0007
    const countBefore = (table) => db.prepare('SELECT count(*) as count FROM ' + table).get().count;
    expect(countBefore('accounts')).toBe(1);
    expect(countBefore('posts_cache')).toBe(1);
    expect(countBefore('crawl_status')).toBe(1);
    expect(countBefore('tracker_rules')).toBe(1);
    expect(countBefore('tracker_events')).toBe(1);
    expect(countBefore('rss_subscriptions')).toBe(1);
    expect(countBefore('rss_entries')).toBe(1);
    expect(countBefore('notification_queue')).toBe(5);
    expect(countBefore('bot_sessions')).toBe(1);
    expect(countBefore('daily_usage')).toBe(1);

    // Apply 0007
    db.exec(readMigration('0007_integrated_output_platform.sql'));

    // Verify new tables exist
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    expect(tables).toContain('generator_instances');

    // Verify all data is preserved row-by-row
    expect(db.prepare('SELECT * FROM accounts').all()).toEqual([
      { id: 1, platform: 'ig', user_id: 'test_user', display_name: 'Test Display', created_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM posts_cache').all()).toEqual([
      { id: 1, platform: 'ig', user_id: 'test_user', post_id: 'post123', canonical_id: 'post123', title: '', date: '2026-07-14T03:00:00Z', link: 'https://inst.com/123', image: 'https://inst.com/img.jpg', description: 'hello', raw_images: '[]', media_type: '', content_hash: '', fetched_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM crawl_status').all()).toEqual([
      { id: 1, platform: 'ig', user_id: 'test_user', last_attempt_at: null, last_success_at: null, last_result: '', last_error: '', last_error_at: null, consecutive_failures: 0, last_post_count: 0, last_new_count: 0, last_empty_reason: '', last_duration_ms: 0, last_alerted_failure_count: 0, updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM tracker_rules').all()).toEqual([
      { id: 1, provider_type: 'stock', target_key: 'AAPL', target_config_json: '{"gte": 150}', condition_type: 'price', condition_value: 150, status: 'active', arm_version: 1, last_value: null, last_observed_at: null, last_source: null, triggered_at: null, created_at: expect.any(String), updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM tracker_events').all()).toEqual([
      { id: 1, rule_id: 1, event_type: 'price', value: 155.5, observed_at: '2026-07-14T03:00:00Z', source: 'source', details_json: null, created_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM rss_subscriptions').all()).toEqual([
      { id: 1, feed_url: 'https://rss.com/feed', feed_url_redacted: 'feed', site_url: null, title: null, status: 'active', interval_minutes: 10, next_check_at: expect.any(String), etag: '', last_modified: '', last_checked_at: '', last_success_at: '', consecutive_failures: 0, last_error: '', created_at: expect.any(String), updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM rss_entries').all()).toEqual([
      { id: 1, subscription_id: 1, entry_key: 'key1', guid: '', link: 'https://rss.com/1', title: '', published_at: '', content_hash: 'hash1', image_url: '', discovered_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM notification_queue ORDER BY id').all()).toEqual([
      { id: 1, kind: 'rss', dedupe_key: 'dedupe-pending', payload_json: '{"msg":"test-pending"}', status: 'pending', attempts: 0, available_at: expect.any(String), processing_started_at: null, lease_token: null, lease_expires_at: null, sent_at: null, last_error: null, created_at: expect.any(String) },
      { id: 2, kind: 'rss', dedupe_key: 'dedupe-processing', payload_json: '{"msg":"test-processing"}', status: 'processing', attempts: 0, available_at: expect.any(String), processing_started_at: null, lease_token: null, lease_expires_at: null, sent_at: null, last_error: null, created_at: expect.any(String) },
      { id: 3, kind: 'rss', dedupe_key: 'dedupe-failed', payload_json: '{"msg":"test-failed"}', status: 'failed', attempts: 0, available_at: expect.any(String), processing_started_at: null, lease_token: null, lease_expires_at: null, sent_at: null, last_error: null, created_at: expect.any(String) },
      { id: 4, kind: 'rss', dedupe_key: 'dedupe-dead', payload_json: '{"msg":"test-dead"}', status: 'dead', attempts: 0, available_at: expect.any(String), processing_started_at: null, lease_token: null, lease_expires_at: null, sent_at: null, last_error: null, created_at: expect.any(String) },
      { id: 5, kind: 'rss', dedupe_key: 'dedupe-sent', payload_json: '{"msg":"test-sent"}', status: 'sent', attempts: 0, available_at: expect.any(String), processing_started_at: null, lease_token: null, lease_expires_at: null, sent_at: null, last_error: null, created_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM bot_sessions').all()).toEqual([
      { chat_id: '12345', flow: 'setup', step: 'step1', data_json: '{"step":1}', expires_at: null, updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM daily_usage').all()).toEqual([
      { usage_date: '2026-07-14', usage_type: 'api', count: 5 }
    ]);
  });
});

describe('Cleanup legacy tables migration (0008)', () => {
  const migrations0008 = [
    '0001_init.sql',
    '0002_fix_unique_constraint.sql',
    '0003_api_usage.sql',
    '0004_post_meta_and_crawl_status.sql',
    '0005_personal_info_hub.sql',
    '0006_rss_secondary_dedupe_indexes.sql',
    '0007_integrated_output_platform.sql',
    '0008_drop_legacy_instagram_tables.sql'
  ];

  it('applies all migrations to a fresh database successfully', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, migrations0008);

    // Verify legacy tables do not exist
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    expect(tables).not.toContain('accounts');
    expect(tables).not.toContain('posts_cache');
    expect(tables).not.toContain('crawl_status');
    expect(tables).not.toContain('api_usage');

    // Verify new tables exist
    expect(tables).toContain('generator_instances');
    expect(tables).toContain('tracker_rules');
    expect(tables).toContain('rss_subscriptions');
    expect(tables).toContain('notification_queue');
    expect(tables).toContain('bot_sessions');
    expect(tables).toContain('daily_usage');
  });

  it('preserves data in non-legacy tables when upgrading from 0007 to 0008 and removes legacy tables', () => {
    const db = new DatabaseSync(':memory:');
    const migrations0007 = migrations0008.slice(0, -1);
    applyMigrations(db, migrations0007);

    // Insert legacy and new data
    db.exec(`
      INSERT INTO accounts (platform, user_id, display_name) VALUES ('ig', 'test_user', 'Test Display');
      INSERT INTO posts_cache (platform, user_id, post_id, canonical_id, date, link, image, description)
      VALUES ('ig', 'test_user', 'post123', 'post123', '2026-07-14T03:00:00Z', 'https://inst.com/123', 'https://inst.com/img.jpg', 'hello');
      INSERT INTO crawl_status (platform, user_id, consecutive_failures) VALUES ('ig', 'test_user', 0);
      INSERT INTO api_usage (date, endpoint, calls) VALUES ('2026-07-14', 'instagram', 5);

      INSERT INTO generator_instances (provider_type, instance_key, config_json)
      VALUES ('stock', 'AAPL', '{"gte": 150}');

      INSERT INTO tracker_rules (provider_type, target_key, target_config_json, condition_type, condition_value, status, arm_version)
      VALUES ('stock', 'AAPL', '{"gte": 150}', 'price', 150.0, 'active', 1);

      INSERT INTO rss_subscriptions (feed_url, feed_url_redacted) VALUES ('https://rss.com/feed', 'feed');

      INSERT INTO notification_queue (kind, dedupe_key, payload_json, status)
      VALUES ('rss', 'dedupe-pending', '{"msg":"test-pending"}', 'pending');

      INSERT INTO bot_sessions (chat_id, flow, step, data_json) VALUES ('12345', 'setup', 'step1', '{"step":1}');
      INSERT INTO daily_usage (usage_date, usage_type, count) VALUES ('2026-07-14', 'deepseek_summary', 5);
    `);

    // Apply 0008
    db.exec(readMigration('0008_drop_legacy_instagram_tables.sql'));

    // Verify legacy tables are gone
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    expect(tables).not.toContain('accounts');
    expect(tables).not.toContain('posts_cache');
    expect(tables).not.toContain('crawl_status');
    expect(tables).not.toContain('api_usage');

    // Verify other tables and data are preserved
    expect(db.prepare('SELECT * FROM generator_instances').all()).toEqual([
      { id: 1, provider_type: 'stock', instance_key: 'AAPL', display_name: '', config_json: '{"gte": 150}', status: 'active', next_refresh_at: null, created_at: expect.any(String), updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM tracker_rules').all()).toEqual([
      { id: 1, provider_type: 'stock', target_key: 'AAPL', target_config_json: '{"gte": 150}', condition_type: 'price', condition_value: 150, status: 'active', arm_version: 1, last_value: null, last_observed_at: null, last_source: null, triggered_at: null, created_at: expect.any(String), updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM rss_subscriptions').all()).toEqual([
      { id: 1, feed_url: 'https://rss.com/feed', feed_url_redacted: 'feed', site_url: null, title: null, status: 'active', interval_minutes: 10, next_check_at: expect.any(String), etag: '', last_modified: '', last_checked_at: '', last_success_at: '', consecutive_failures: 0, last_error: '', created_at: expect.any(String), updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM notification_queue ORDER BY id').all()).toEqual([
      { id: 1, kind: 'rss', dedupe_key: 'dedupe-pending', payload_json: '{"msg":"test-pending"}', status: 'pending', attempts: 0, available_at: expect.any(String), processing_started_at: null, lease_token: null, lease_expires_at: null, sent_at: null, last_error: null, created_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM bot_sessions').all()).toEqual([
      { chat_id: '12345', flow: 'setup', step: 'step1', data_json: '{"step":1}', expires_at: null, updated_at: expect.any(String) }
    ]);
    expect(db.prepare('SELECT * FROM daily_usage').all()).toEqual([
      { usage_date: '2026-07-14', usage_type: 'deepseek_summary', count: 5 }
    ]);
  });

  it('can be run multiple times without error (idempotency)', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, migrations0008.slice(0, -1)); // Up to 0007

    // Run migration 0008 first time
    expect(() => db.exec(readMigration('0008_drop_legacy_instagram_tables.sql'))).not.toThrow();

    // Run migration 0008 second time
    expect(() => db.exec(readMigration('0008_drop_legacy_instagram_tables.sql'))).not.toThrow();

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    expect(tables).not.toContain('accounts');
    expect(tables).not.toContain('posts_cache');
    expect(tables).not.toContain('crawl_status');
    expect(tables).not.toContain('api_usage');
  });
});

describe('Remove push, bot, and monitor tables migrations (0009-0011)', () => {
  const allMigrations = [
    '0001_init.sql',
    '0002_fix_unique_constraint.sql',
    '0003_api_usage.sql',
    '0004_post_meta_and_crawl_status.sql',
    '0005_personal_info_hub.sql',
    '0006_rss_secondary_dedupe_indexes.sql',
    '0007_integrated_output_platform.sql',
    '0008_drop_legacy_instagram_tables.sql',
    '0009_remove_push.sql',
    '0010_remove_bot.sql',
    '0011_remove_monitor.sql',
    '0012_remove_stock_generators.sql'
  ];

  it('applies all migrations to a fresh database and drops push/bot/monitor tables', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, allMigrations);

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    expect(tables).not.toContain('rss_subscriptions');
    expect(tables).not.toContain('rss_entries');
    expect(tables).not.toContain('notification_queue');
    expect(tables).not.toContain('bot_sessions');
    expect(tables).not.toContain('tracker_rules');
    expect(tables).not.toContain('tracker_events');

    // Generator tables survive
    expect(tables).toContain('generator_instances');
    expect(tables).toContain('generator_items');
    expect(tables).toContain('generator_status');
  });

  it('drops tables with existing data and is safe to reapply', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, allMigrations.slice(0, 8)); // Up to 0008

    db.exec(`
      INSERT INTO rss_subscriptions (feed_url, feed_url_redacted) VALUES ('https://rss.com/feed', 'feed');
      INSERT INTO rss_entries (subscription_id, entry_key) VALUES (1, 'key1');
      INSERT INTO notification_queue (kind, dedupe_key, payload_json, status) VALUES ('rss', 'k', '{}', 'pending');
      INSERT INTO bot_sessions (chat_id, flow, step, data_json) VALUES ('12345', 'setup', 'step1', '{}');
      INSERT INTO tracker_rules (provider_type, target_key, target_config_json, condition_type, condition_value, status, arm_version)
      VALUES ('stock', 'sh600519', '{}', 'gte', 1700.0, 'active', 1);
      INSERT INTO tracker_events (rule_id, event_type, value) VALUES (1, 'price', 1700.0);
    `);

    applyMigrations(db, allMigrations.slice(8));

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    expect(tables).not.toContain('rss_subscriptions');
    expect(tables).not.toContain('rss_entries');
    expect(tables).not.toContain('notification_queue');
    expect(tables).not.toContain('bot_sessions');
    expect(tables).not.toContain('tracker_rules');
    expect(tables).not.toContain('tracker_events');

    // Reapplying is idempotent
    expect(() => applyMigrations(db, allMigrations.slice(8))).not.toThrow();
  });
});

describe('Remove stock generators migration (0012)', () => {
  const through0007 = [
    '0001_init.sql',
    '0002_fix_unique_constraint.sql',
    '0003_api_usage.sql',
    '0004_post_meta_and_crawl_status.sql',
    '0005_personal_info_hub.sql',
    '0006_rss_secondary_dedupe_indexes.sql',
    '0007_integrated_output_platform.sql'
  ];

  const allMigrations = [
    ...through0007,
    '0008_drop_legacy_instagram_tables.sql',
    '0009_remove_push.sql',
    '0010_remove_bot.sql',
    '0011_remove_monitor.sql',
    '0012_remove_stock_generators.sql'
  ];

  function count(db, sql) {
    return db.prepare(sql).get().count;
  }

  function sequence(db, table) {
    return db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table).seq;
  }

  function seedMixedDatabase(db) {
    db.exec(`
      INSERT INTO rss_subscriptions (id, feed_url, feed_url_redacted, title)
      VALUES (1, 'https://example.com/history.xml', 'history', 'History');
      INSERT INTO rss_entries (id, subscription_id, entry_key, guid, link, title)
      VALUES (1, 1, 'rss-entry-1', 'rss-guid-1', 'https://example.com/history/1', 'Old entry');
      INSERT INTO notification_queue (id, kind, dedupe_key, payload_json, status)
      VALUES (1, 'rss', 'dedupe-1', '{}', 'pending');

      INSERT INTO generator_instances (id, provider_type, instance_key, display_name, config_json, status)
      VALUES
        (10, 'stock', '600519', 'Kweichow Moutai', '{}', 'active'),
        (11, 'instagram', 'jjlin', 'JJ Lin', '{"configVersion":1}', 'active');

      INSERT INTO generator_items (
        id, generator_id, item_key, canonical_id, content_hash, title, description_html, link, published_at
      ) VALUES
        (31, 10, 'stock-quote-1', 'stock-canon-1', 'stock-hash-1', 'Moutai 1700', '<p>1700</p>', 'https://finance.sina.com.cn/realstock/company/sh600519/nc.shtml', '2026-08-10T01:59:00.000Z'),
        (32, 10, 'stock-quote-2', 'stock-canon-2', 'stock-hash-2', 'Moutai 1701', '<p>1701</p>', 'https://finance.sina.com.cn/realstock/company/sh600519/nc.shtml', '2026-08-10T02:00:00.000Z'),
        (41, 11, 'ig-item-1', 'ig-canonical-1', 'ig-hash-1', 'Hello', '<p>Hello</p>', 'https://www.instagram.com/p/ig-item-1/', '2026-07-14T04:00:00.000Z');

      INSERT INTO generator_status (generator_id, last_result, last_item_count)
      VALUES (10, 'success', 2), (11, 'success', 1);
    `);
  }

  function snapshotInstagram(db) {
    return {
      instance: db.prepare(
        `SELECT id, provider_type, instance_key, display_name, config_json, status
         FROM generator_instances WHERE id = 11`
      ).get(),
      item: db.prepare(
        `SELECT id, generator_id, item_key, canonical_id, content_hash, title, link, published_at
         FROM generator_items WHERE generator_id = 11`
      ).get(),
      status: db.prepare(
        `SELECT generator_id, last_result, last_item_count
         FROM generator_status WHERE generator_id = 11`
      ).get()
    };
  }

  function renderInstagramGuid(item) {
    const xml = renderRssFeed(
      { title: 'JJ Lin', link: 'https://www.instagram.com/jjlin/', description: 'Instagram' },
      [{
        itemKey: item.item_key,
        canonicalId: item.canonical_id,
        link: item.link,
        title: item.title,
        descriptionHtml: '<p>Hello</p>',
        publishedAt: item.published_at
      }],
      'https://example.com/feeds/11.xml'
    );
    const match = xml.match(/<guid isPermaLink="false">([^<]+)<\/guid>/);
    return match?.[1] ?? '';
  }

  it('deletes only stock rows, keeps Instagram identity and historical RSS, and is safe to reapply', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, through0007);
    seedMixedDatabase(db);

    const before = {
      stockInstances: count(db, "SELECT count(*) as count FROM generator_instances WHERE provider_type = 'stock'"),
      stockItems: count(db, 'SELECT count(*) as count FROM generator_items WHERE generator_id = 10'),
      stockStatus: count(db, 'SELECT count(*) as count FROM generator_status WHERE generator_id = 10'),
      instagramInstances: count(db, "SELECT count(*) as count FROM generator_instances WHERE provider_type = 'instagram'"),
      instagramItems: count(db, 'SELECT count(*) as count FROM generator_items WHERE generator_id = 11'),
      instagramStatus: count(db, 'SELECT count(*) as count FROM generator_status WHERE generator_id = 11'),
      rssSubscriptions: count(db, 'SELECT count(*) as count FROM rss_subscriptions'),
      rssEntries: count(db, 'SELECT count(*) as count FROM rss_entries'),
      notificationQueue: count(db, 'SELECT count(*) as count FROM notification_queue'),
      instanceSequence: sequence(db, 'generator_instances'),
      itemSequence: sequence(db, 'generator_items')
    };
    expect(before).toEqual({
      stockInstances: 1,
      stockItems: 2,
      stockStatus: 1,
      instagramInstances: 1,
      instagramItems: 1,
      instagramStatus: 1,
      rssSubscriptions: 1,
      rssEntries: 1,
      notificationQueue: 1,
      instanceSequence: 11,
      itemSequence: 41
    });

    const instagramBefore = snapshotInstagram(db);
    const guidBefore = renderInstagramGuid(instagramBefore.item);
    expect(guidBefore).toBe('ig-canonical-1');

    applyMigrations(db, ['0012_remove_stock_generators.sql']);

    expect({
      stockInstances: count(db, "SELECT count(*) as count FROM generator_instances WHERE provider_type = 'stock'"),
      stockItems: count(db, 'SELECT count(*) as count FROM generator_items WHERE generator_id = 10'),
      stockStatus: count(db, 'SELECT count(*) as count FROM generator_status WHERE generator_id = 10'),
      instagramInstances: count(db, "SELECT count(*) as count FROM generator_instances WHERE provider_type = 'instagram'"),
      instagramItems: count(db, 'SELECT count(*) as count FROM generator_items WHERE generator_id = 11'),
      instagramStatus: count(db, 'SELECT count(*) as count FROM generator_status WHERE generator_id = 11'),
      rssSubscriptions: count(db, 'SELECT count(*) as count FROM rss_subscriptions'),
      rssEntries: count(db, 'SELECT count(*) as count FROM rss_entries'),
      notificationQueue: count(db, 'SELECT count(*) as count FROM notification_queue'),
      instanceSequence: sequence(db, 'generator_instances'),
      itemSequence: sequence(db, 'generator_items')
    }).toEqual({
      stockInstances: 0,
      stockItems: 0,
      stockStatus: 0,
      instagramInstances: 1,
      instagramItems: 1,
      instagramStatus: 1,
      rssSubscriptions: 1,
      rssEntries: 1,
      notificationQueue: 1,
      instanceSequence: 11,
      itemSequence: 41
    });

    const instagramAfter = snapshotInstagram(db);
    expect(instagramAfter).toEqual(instagramBefore);
    expect(instagramAfter.instance.id).toBe(11);
    expect(renderInstagramGuid(instagramAfter.item)).toBe(guidBefore);

    expect(db.prepare('SELECT id, entry_key, guid FROM rss_entries').get()).toEqual({
      id: 1,
      entry_key: 'rss-entry-1',
      guid: 'rss-guid-1'
    });

    applyMigrations(db, ['0012_remove_stock_generators.sql']);
    expect(count(db, "SELECT count(*) as count FROM generator_instances WHERE provider_type = 'stock'")).toBe(0);
    expect(snapshotInstagram(db)).toEqual(instagramBefore);
    expect(count(db, 'SELECT count(*) as count FROM rss_entries')).toBe(1);
    expect(sequence(db, 'generator_instances')).toBe(11);
  });

  it('applies every migration from 0001 on an empty database', () => {
    const db = new DatabaseSync(':memory:');
    expect(() => applyMigrations(db, allMigrations)).not.toThrow();

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
    expect(tables).toContain('generator_instances');
    expect(tables).toContain('generator_items');
    expect(tables).toContain('generator_status');
    expect(count(db, 'SELECT count(*) as count FROM generator_instances')).toBe(0);

    expect(() => applyMigrations(db, ['0012_remove_stock_generators.sql'])).not.toThrow();
    expect(count(db, 'SELECT count(*) as count FROM generator_instances')).toBe(0);
  });

  it('does not reset sequences or mention unrelated tables', () => {
    const sql = readMigration('0012_remove_stock_generators.sql');
    expect(sql).toContain('BEGIN TRANSACTION;');
    expect(sql).toContain('COMMIT;');
    expect(sql).not.toMatch(/DELETE\s+FROM\s+sqlite_sequence/i);
    expect(sql.toUpperCase()).not.toContain('VACUUM');
    expect(sql).not.toContain('rss_subscriptions');
    expect(sql).not.toContain('rss_entries');
    expect(sql).not.toContain('notification_queue');
  });
});

describe('Generator lease and native-id migration (0013)', () => {
  const allMigrations = [
    '0001_init.sql',
    '0002_fix_unique_constraint.sql',
    '0003_api_usage.sql',
    '0004_post_meta_and_crawl_status.sql',
    '0005_personal_info_hub.sql',
    '0006_rss_secondary_dedupe_indexes.sql',
    '0007_integrated_output_platform.sql',
    '0008_drop_legacy_instagram_tables.sql',
    '0009_remove_push.sql',
    '0010_remove_bot.sql',
    '0011_remove_monitor.sql',
    '0012_remove_stock_generators.sql',
    '0013_generator_lease_native_id.sql'
  ];

  function count(db, sql) {
    return db.prepare(sql).get().count;
  }

  function sequence(db, table) {
    const row = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table);
    return row ? row.seq : null;
  }

  function seedInstagram(db) {
    db.exec(`
      INSERT INTO generator_instances (id, provider_type, instance_key, display_name, config_json, status)
      VALUES (11, 'instagram', 'jjlin', 'JJ Lin', '{"configVersion":1}', 'active');
      INSERT INTO generator_items (
        id, generator_id, item_key, canonical_id, content_hash, title, description_html, link, published_at
      ) VALUES (
        41, 11, 'ig-item-1', 'ig-canonical-1', 'ig-hash-1', 'Hello', '<p>Hello</p>',
        'https://www.instagram.com/p/ig-item-1/', '2026-07-14T04:00:00.000Z'
      );
      INSERT INTO generator_status (generator_id, last_result, last_item_count)
      VALUES (11, 'success', 1);
    `);
  }

  it('keeps the 0007 unique content hash index in the original migration', () => {
    const sql = readMigration('0007_integrated_output_platform.sql');
    expect(sql).toContain('idx_generator_items_content_hash_unique');
    expect(readMigration('0013_generator_lease_native_id.sql')).not.toMatch(/DELETE\s+FROM\s+sqlite_sequence/i);
    expect(readMigration('0013_generator_lease_native_id.sql')).not.toMatch(/DELETE\s+FROM\s+generator_items/i);
    expect(readMigration('0013_generator_lease_native_id.sql')).not.toMatch(/DELETE\s+FROM\s+generator_instances/i);
  });

  it('applies 0001 through 0013 on an empty database and drops the content hash unique index', () => {
    const db = new DatabaseSync(':memory:');
    expect(() => applyMigrations(db, allMigrations)).not.toThrow();

    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'generator_items'"
    ).all().map(row => row.name);
    expect(indexes).not.toContain('idx_generator_items_content_hash_unique');
    expect(indexes).toContain('idx_generator_items_content_hash');
    expect(indexes).toContain('idx_generator_items_canonical_unique');

    const columns = db.prepare('PRAGMA table_info(generator_instances)').all().map(row => row.name);
    expect(columns).toEqual(expect.arrayContaining([
      'lease_owner',
      'lease_until',
      'instance_version',
      'interval_minutes'
    ]));
    expect(count(db, 'SELECT count(*) as count FROM generator_instances')).toBe(0);
  });

  it('upgrades an existing library without deleting Instagram rows or resetting sequences', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, allMigrations.slice(0, -1));
    seedInstagram(db);

    const before = {
      id: 11,
      itemId: 41,
      canonical: 'ig-canonical-1',
      instanceSequence: sequence(db, 'generator_instances'),
      itemSequence: sequence(db, 'generator_items'),
      instances: count(db, "SELECT count(*) as count FROM generator_instances WHERE provider_type = 'instagram'")
    };
    expect(before).toEqual({
      id: 11,
      itemId: 41,
      canonical: 'ig-canonical-1',
      instanceSequence: 11,
      itemSequence: 41,
      instances: 1
    });

    applyMigrations(db, ['0013_generator_lease_native_id.sql']);

    const instance = db.prepare(
      `SELECT id, provider_type, instance_key, instance_version, interval_minutes
       FROM generator_instances WHERE id = 11`
    ).get();
    const item = db.prepare(
      `SELECT id, item_key, canonical_id, content_hash, title, published_at, published_at_state
       FROM generator_items WHERE id = 41`
    ).get();
    expect(instance).toEqual({
      id: 11,
      provider_type: 'instagram',
      instance_key: 'jjlin',
      instance_version: 1,
      interval_minutes: 1
    });
    expect(item).toMatchObject({
      id: 41,
      item_key: 'ig-item-1',
      canonical_id: 'ig-canonical-1',
      content_hash: 'ig-hash-1',
      title: 'Hello',
      published_at: '2026-07-14T04:00:00.000Z',
      published_at_state: 'known'
    });
    expect(sequence(db, 'generator_instances')).toBe(11);
    expect(sequence(db, 'generator_items')).toBe(41);
    expect(count(db, "SELECT count(*) as count FROM generator_instances WHERE provider_type = 'instagram'")).toBe(1);

    db.exec(`
      INSERT INTO generator_items (
        generator_id, item_key, canonical_id, content_hash, title, published_at, published_at_state
      ) VALUES
        (11, 'ig-item-2', 'ig-canonical-2', 'same-body', 'Same', '2026-07-14T05:00:00.000Z', 'known'),
        (11, 'ig-item-3', 'ig-canonical-3', 'same-body', 'Same', '2026-07-14T05:01:00.000Z', 'known');
    `);
    expect(count(db, "SELECT count(*) as count FROM generator_items WHERE content_hash = 'same-body'")).toBe(2);

    expect(() => db.exec(`
      CREATE UNIQUE INDEX idx_generator_items_content_hash_unique
      ON generator_items(generator_id, content_hash) WHERE content_hash <> '';
    `)).toThrow(/UNIQUE/);
    expect(count(db, 'SELECT count(*) as count FROM generator_items WHERE generator_id = 11')).toBe(3);
    expect(sequence(db, 'generator_items')).toBeGreaterThanOrEqual(41);
  });
});
