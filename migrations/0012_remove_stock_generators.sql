-- Remove stock Generator rows only.
-- Wrangler strips this BEGIN/COMMIT pair and runs the remaining statements
-- in one D1 batch, which is its own transaction. node:sqlite keeps the pair.
-- Deletes only provider_type = 'stock'. Does not rewind autoincrement counters,
-- touch other providers, or touch historical hub tables.
-- Safe to re-run: matching rows are already gone.

BEGIN TRANSACTION;

DELETE FROM generator_items
WHERE generator_id IN (
  SELECT id FROM generator_instances WHERE provider_type = 'stock'
);

DELETE FROM generator_status
WHERE generator_id IN (
  SELECT id FROM generator_instances WHERE provider_type = 'stock'
);

DELETE FROM generator_instances
WHERE provider_type = 'stock';

COMMIT;
