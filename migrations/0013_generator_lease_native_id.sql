-- GATE-02: instance leases, versions, intervals, and native-id dedupe.
-- Append-only. Do not edit migrations 0001-0012.
-- Does not DELETE generator rows, does not touch sqlite_sequence, and does not
-- rewind Instagram history. Drops only the content_hash UNIQUE index that
-- collapsed distinct native ids with the same body.
-- Not safe to re-apply: ADD COLUMN fails once the columns exist.
-- Reverting the application code does not restore that UNIQUE index. If rows
-- with the same content_hash and different native ids exist, recreating the
-- index fails until those rows are reconciled.

ALTER TABLE generator_instances ADD COLUMN lease_owner TEXT;
ALTER TABLE generator_instances ADD COLUMN lease_until TEXT;
ALTER TABLE generator_instances ADD COLUMN instance_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE generator_instances ADD COLUMN interval_minutes INTEGER NOT NULL DEFAULT 1;

ALTER TABLE generator_items ADD COLUMN discovered_at TEXT;
ALTER TABLE generator_items ADD COLUMN persisted_at TEXT;
ALTER TABLE generator_items ADD COLUMN rss_visible_at TEXT;
ALTER TABLE generator_items ADD COLUMN published_at_state TEXT NOT NULL DEFAULT 'unknown';

UPDATE generator_items
SET published_at_state = 'known'
WHERE published_at IS NOT NULL AND published_at <> '';

UPDATE generator_items
SET discovered_at = COALESCE(discovered_at, fetched_at),
    persisted_at = COALESCE(persisted_at, fetched_at),
    rss_visible_at = COALESCE(rss_visible_at, fetched_at)
WHERE discovered_at IS NULL
   OR persisted_at IS NULL
   OR rss_visible_at IS NULL;

DROP INDEX IF EXISTS idx_generator_items_content_hash_unique;

CREATE INDEX IF NOT EXISTS idx_generator_items_content_hash
  ON generator_items(generator_id, content_hash)
  WHERE content_hash <> '';
