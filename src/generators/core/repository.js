// Generator Repository Implementation

const INSTANCE_STATUSES = new Set(['active', 'paused', 'attention']);
const LAST_RESULTS = new Set([
  'success',
  'failed',
  'empty',
  'error',
  'rate_limited',
  'restricted',
  'invalid_empty',
  'unattested_empty'
]);

const SECRET_CONFIG_KEYS = new Set([
  'cookie',
  'cookies',
  'token',
  'access_token',
  'auth_token',
  'authorization',
  'password',
  'passwd',
  'secret',
  'session',
  'sessionid',
  'csrf',
  'csrf_token',
  'api_key',
  'apikey',
  'credential',
  'credentials'
]);

const INSTANCE_COLUMNS = `id, provider_type as providerType, instance_key as instanceKey,
            display_name as displayName, config_json as configJson, status, next_refresh_at as nextRefreshAt,
            created_at as createdAt, updated_at as updatedAt,
            lease_owner as leaseOwner, lease_until as leaseUntil,
            instance_version as instanceVersion, interval_minutes as intervalMinutes`;

function normalizeAndValidateString(val, name) {
  if (typeof val !== 'string') {
    throw new Error(`Invalid ${name}`);
  }
  const normalized = val.trim().toLowerCase();
  if (normalized === '') {
    throw new Error(`Invalid ${name}`);
  }
  return normalized;
}

function assertNoStoredSecrets(value) {
  if (Array.isArray(value)) {
    for (const entry of value) assertNoStoredSecrets(entry);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_CONFIG_KEYS.has(String(key).toLowerCase())) {
      throw new Error('Refusing to store credential in generator config');
    }
    assertNoStoredSecrets(child);
  }
}

function assertStatus(status) {
  if (!INSTANCE_STATUSES.has(status)) {
    throw new Error('Invalid status');
  }
}

function mapInstance(row) {
  if (!row) return null;
  return {
    id: row.id,
    providerType: row.providerType,
    instanceKey: row.instanceKey,
    displayName: row.displayName,
    config: JSON.parse(row.configJson),
    status: row.status,
    nextRefreshAt: row.nextRefreshAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    leaseOwner: row.leaseOwner ?? null,
    leaseUntil: row.leaseUntil ?? null,
    instanceVersion: row.instanceVersion,
    intervalMinutes: row.intervalMinutes
  };
}

function normalizeConfig(config) {
  if (config === undefined) {
    return { configVersion: 1 };
  }
  let parsed = config;
  if (typeof config === 'string') {
    try {
      parsed = JSON.parse(config);
    } catch (e) {
      throw new Error('Invalid config JSON');
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.prototype.toString.call(parsed) !== '[object Object]') {
    throw new Error('Invalid config type');
  }
  assertNoStoredSecrets(parsed);
  const finalConfig = { ...parsed };
  finalConfig.configVersion = 1;
  assertNoStoredSecrets(finalConfig);
  return finalConfig;
}

export async function createInstance(db, { providerType, instanceKey, displayName, config, status, intervalMinutes }) {
  if (status !== undefined) assertStatus(status);
  const normalizedProvider = normalizeAndValidateString(providerType, 'provider type');
  const normalizedKey = normalizeAndValidateString(instanceKey, 'instance key');
  const finalConfig = normalizeConfig(config);
  const configJson = JSON.stringify(finalConfig);
  const finalStatus = status || 'active';
  const finalInterval = intervalMinutes === undefined ? 1 : intervalMinutes;
  if (!Number.isInteger(finalInterval) || finalInterval <= 0) {
    throw new Error('intervalMinutes must be a positive integer');
  }

  if (typeof db.batch !== 'function') {
    throw new Error('Database batch operation is not supported');
  }

  const stmt1 = db.prepare(
    `INSERT INTO generator_instances (
       provider_type, instance_key, display_name, config_json, status, next_refresh_at, interval_minutes
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(normalizedProvider, normalizedKey, displayName || '', configJson, finalStatus, null, finalInterval);

  const stmt2 = db.prepare(
    `INSERT OR IGNORE INTO generator_status (generator_id, consecutive_failures, last_item_count, last_new_count, last_duration_ms, last_alerted_failure_count)
     SELECT id, 0, 0, 0, 0, 0 FROM generator_instances WHERE provider_type = ? AND instance_key = ?`
  ).bind(normalizedProvider, normalizedKey);

  const results = await db.batch([stmt1, stmt2]);
  const id = results[0].meta.last_row_id;

  return {
    id,
    providerType: normalizedProvider,
    instanceKey: normalizedKey,
    displayName: displayName || '',
    config: finalConfig,
    status: finalStatus,
    nextRefreshAt: null,
    leaseOwner: null,
    leaseUntil: null,
    instanceVersion: 1,
    intervalMinutes: finalInterval
  };
}

export async function getInstance(db, id) {
  const row = await db.prepare(
    `SELECT ${INSTANCE_COLUMNS}
     FROM generator_instances WHERE id = ?`
  ).bind(id).first();
  return mapInstance(row);
}

export async function getInstanceByKey(db, providerType, instanceKey) {
  const normalizedProvider = normalizeAndValidateString(providerType, 'provider type');
  const normalizedKey = normalizeAndValidateString(instanceKey, 'instance key');
  const row = await db.prepare(
    `SELECT ${INSTANCE_COLUMNS}
     FROM generator_instances WHERE provider_type = ? AND instance_key = ?`
  ).bind(normalizedProvider, normalizedKey).first();
  return mapInstance(row);
}

export async function listInstances(db, { providerType, status } = {}) {
  let sql = `SELECT ${INSTANCE_COLUMNS}
             FROM generator_instances`;
  const conditions = [];
  const params = [];

  if (providerType !== undefined) {
    const normalizedProvider = normalizeAndValidateString(providerType, 'provider type');
    conditions.push('provider_type = ?');
    params.push(normalizedProvider);
  }
  if (status) {
    assertStatus(status);
    conditions.push('status = ?');
    params.push(status);
  }

  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY created_at DESC';

  const { results } = await db.prepare(sql).bind(...params).all();
  return (results || []).map(row => mapInstance(row));
}

export async function listAdminInstances(db) {
  const { results } = await db.prepare(
    `SELECT i.id, i.provider_type as providerType, i.instance_key as instanceKey,
            i.display_name as displayName, i.config_json as configJson, i.status,
            i.next_refresh_at as nextRefreshAt, i.created_at as createdAt, i.updated_at as updatedAt,
            i.lease_owner as leaseOwner, i.lease_until as leaseUntil,
            i.instance_version as instanceVersion, i.interval_minutes as intervalMinutes,
            s.last_success_at as lastSuccessAt, s.last_error as lastError, s.last_result as lastResult,
            (SELECT MAX(discovered_at) FROM generator_items WHERE generator_id = i.id) as lastDiscoveredAt
     FROM generator_instances i
     LEFT JOIN generator_status s ON s.generator_id = i.id
     ORDER BY i.id ASC`
  ).all();
  return (results || []).map(row => ({
    ...mapInstance(row),
    lastSuccessAt: row.lastSuccessAt || null,
    lastError: row.lastError || '',
    lastResult: row.lastResult || '',
    lastDiscoveredAt: row.lastDiscoveredAt || null,
    credentialHealth: 'unknown'
  }));
}

export async function updateInstance(db, id, updates = {}) {
  const { displayName, config, status, nextRefreshAt, intervalMinutes } = updates;
  const fields = [];
  const params = [];

  if (displayName !== undefined) {
    fields.push('display_name = ?');
    params.push(displayName || '');
  }
  if (config !== undefined) {
    const finalConfig = normalizeConfig(config);
    fields.push('config_json = ?');
    params.push(JSON.stringify(finalConfig));
  }
  if (status !== undefined) {
    assertStatus(status);
    fields.push('status = ?');
    params.push(status);
  }
  if (intervalMinutes !== undefined) {
    if (!Number.isInteger(intervalMinutes) || intervalMinutes <= 0) {
      throw new Error('intervalMinutes must be a positive integer');
    }
    fields.push('interval_minutes = ?');
    params.push(intervalMinutes);
  }
  if (nextRefreshAt !== undefined) {
    fields.push('next_refresh_at = ?');
    params.push(nextRefreshAt instanceof Date ? nextRefreshAt.toISOString() : nextRefreshAt);
  }

  if (fields.length === 0) return false;

  // Pause, edit, and interval changes invalidate an in-flight lease.
  // A nextRefreshAt-only write does not, so the scheduler can still commit.
  if (displayName !== undefined || config !== undefined || status !== undefined || intervalMinutes !== undefined) {
    fields.push('instance_version = instance_version + 1');
    fields.push('lease_owner = NULL');
    fields.push('lease_until = NULL');
  }

  fields.push("updated_at = datetime('now')");
  params.push(id);

  const sql = `UPDATE generator_instances SET ${fields.join(', ')} WHERE id = ?`;
  const result = await db.prepare(sql).bind(...params).run();
  return result.meta.changes > 0;
}

export async function deleteInstance(db, id) {
  if (typeof db.batch !== 'function') {
    throw new Error('Database batch operation is not supported');
  }
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('Invalid ID');
  }
  const deletedCount = await deleteInstances(db, [id]);
  return deletedCount > 0;
}

export async function deleteInstances(db, ids) {
  if (typeof db.batch !== 'function') {
    throw new Error('Database batch operation is not supported');
  }
  if (!Array.isArray(ids)) {
    throw new Error('IDs must be an array');
  }
  if (ids.length === 0) return 0;

  const uniqueIds = [];
  const seen = new Set();
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('Invalid ID');
    }
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  const placeholders = uniqueIds.map(() => '?').join(',');
  const statements = [
    db.prepare(`DELETE FROM generator_status WHERE generator_id IN (${placeholders})`).bind(...uniqueIds),
    db.prepare(`DELETE FROM generator_items WHERE generator_id IN (${placeholders})`).bind(...uniqueIds),
    db.prepare(`DELETE FROM generator_instances WHERE id IN (${placeholders})`).bind(...uniqueIds)
  ];

  const results = await db.batch(statements);
  return results[2].meta.changes;
}

export async function getDueInstances(db, nowStr) {
  const current = nowStr || new Date().toISOString();
  const { results } = await db.prepare(
    `SELECT ${INSTANCE_COLUMNS}
     FROM generator_instances
     WHERE status = 'active'
       AND (next_refresh_at IS NULL OR next_refresh_at = '' OR next_refresh_at <= ?)
     ORDER BY next_refresh_at ASC, id ASC`
  ).bind(current).all();

  return (results || []).map(row => mapInstance(row));
}

export async function getStatus(db, generatorId) {
  const row = await db.prepare(
    `SELECT generator_id as generatorId, last_attempt_at as lastAttemptAt, last_success_at as lastSuccessAt,
            last_result as lastResult, last_error as lastError, consecutive_failures as consecutiveFailures,
            last_item_count as lastItemCount, last_new_count as lastNewCount, last_duration_ms as lastDurationMs,
            last_alerted_failure_count as lastAlertedFailureCount, updated_at as updatedAt
     FROM generator_status WHERE generator_id = ?`
  ).bind(generatorId).first();
  return row || null;
}

export async function updateStatus(db, generatorId, updates = {}) {
  const fields = [];
  const params = [];

  const mapping = {
    lastAttemptAt: 'last_attempt_at',
    lastSuccessAt: 'last_success_at',
    lastResult: 'last_result',
    lastError: 'last_error',
    consecutiveFailures: 'consecutive_failures',
    lastItemCount: 'last_item_count',
    lastNewCount: 'last_new_count',
    lastDurationMs: 'last_duration_ms',
    lastAlertedFailureCount: 'last_alerted_failure_count'
  };

  for (const [key, col] of Object.entries(mapping)) {
    if (updates[key] !== undefined) {
      fields.push(`${col} = ?`);
      let val = updates[key];
      if (val instanceof Date) val = val.toISOString();
      params.push(val);
    }
  }

  if (fields.length === 0) return false;

  fields.push("updated_at = datetime('now')");
  params.push(generatorId);

  const sql = `UPDATE generator_status SET ${fields.join(', ')} WHERE generator_id = ?`;
  const result = await db.prepare(sql).bind(...params).run();
  return result.meta.changes > 0;
}

export async function updateRefreshState(db, id, { nextRefreshAt, statusUpdates, lease = null, instanceStatus = null, nowIso = null }) {
  if (typeof db.batch !== 'function') {
    throw new Error('Database batch operation is not supported');
  }
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('Invalid generator ID');
  }

  const allowedFields = {
    lastAttemptAt: 'last_attempt_at',
    lastSuccessAt: 'last_success_at',
    lastResult: 'last_result',
    lastError: 'last_error',
    consecutiveFailures: 'consecutive_failures',
    lastItemCount: 'last_item_count',
    lastNewCount: 'last_new_count',
    lastDurationMs: 'last_duration_ms',
    lastAlertedFailureCount: 'last_alerted_failure_count'
  };

  const statusFields = [];
  const statusParams = [];

  for (const [key, val] of Object.entries(statusUpdates || {})) {
    if (!Object.hasOwn(allowedFields, key)) {
      throw new Error(`Invalid status field: ${key}`);
    }
    const colName = allowedFields[key];
    statusFields.push(`${colName} = ?`);
    let boundVal = val;
    if (boundVal instanceof Date) {
      if (isNaN(boundVal.getTime())) {
        throw new Error(`Invalid Date object for field ${key}`);
      }
      boundVal = boundVal.toISOString();
    }

    // Value validation
    if (key === 'lastResult') {
      if (!LAST_RESULTS.has(boundVal)) {
        throw new Error(`Invalid lastResult value: ${boundVal}`);
      }
    }
    if (key === 'consecutiveFailures' || key === 'lastItemCount' || key === 'lastNewCount' || key === 'lastDurationMs' || key === 'lastAlertedFailureCount') {
      if (boundVal !== null && boundVal !== undefined && (!Number.isInteger(boundVal) || boundVal < 0)) {
        throw new Error(`Invalid numeric value for field ${key}: ${boundVal}`);
      }
    }
    if (key === 'lastAttemptAt' || key === 'lastSuccessAt') {
      if (boundVal !== null && boundVal !== undefined && typeof boundVal === 'string') {
        const parsed = new Date(boundVal);
        if (isNaN(parsed.getTime())) {
          throw new Error(`Invalid date string for field ${key}: ${boundVal}`);
        }
      }
    }
    statusParams.push(boundVal);
  }

  statusFields.push("updated_at = datetime('now')");
  statusParams.push(id);
  let statusSql = `UPDATE generator_status SET ${statusFields.join(', ')} WHERE generator_id = ?`;

  let nextRefreshAtStr = null;
  if (nextRefreshAt instanceof Date) {
    if (isNaN(nextRefreshAt.getTime())) {
      throw new Error('Invalid nextRefreshAt Date');
    }
    nextRefreshAtStr = nextRefreshAt.toISOString();
  } else if (typeof nextRefreshAt === 'string') {
    const parsed = new Date(nextRefreshAt);
    if (isNaN(parsed.getTime())) {
      throw new Error('Invalid nextRefreshAt date string');
    }
    nextRefreshAtStr = nextRefreshAt;
  } else if (nextRefreshAt !== null && nextRefreshAt !== undefined) {
    throw new Error('Invalid nextRefreshAt value type');
  }

  if (instanceStatus !== null && instanceStatus !== undefined) {
    assertStatus(instanceStatus);
  }

  const instanceParams = [nextRefreshAtStr];
  let instanceSql = `UPDATE generator_instances SET next_refresh_at = ?, updated_at = datetime('now')`;
  if (instanceStatus !== null && instanceStatus !== undefined) {
    instanceSql += `, status = ?`;
    instanceParams.push(instanceStatus);
  }
  if (lease) {
    instanceSql += `, lease_owner = NULL, lease_until = NULL`;
  }
  instanceSql += ` WHERE id = ?`;
  instanceParams.push(id);
  if (lease) {
    if (typeof nowIso !== 'string' || nowIso === '') {
      throw new Error('Leased refresh state update requires nowIso');
    }
    instanceSql += ` AND lease_owner = ? AND instance_version = ? AND status = 'active' AND lease_until > ?`;
    instanceParams.push(lease.owner, lease.instanceVersion, nowIso);
    statusSql += ` AND EXISTS (
      SELECT 1 FROM generator_instances
      WHERE id = ? AND lease_owner = ? AND instance_version = ? AND status = 'active' AND lease_until > ?
    )`;
    statusParams.push(id, lease.owner, lease.instanceVersion, nowIso);
  }

  // Status is applied while the lease is still held. The instance update clears it.
  const statements = [
    db.prepare(statusSql).bind(...statusParams),
    db.prepare(instanceSql).bind(...instanceParams)
  ];

  const results = await db.batch(statements);
  return results[1].meta.changes > 0;
}


function assertItem(item) {
  if (!item || !item.itemKey || typeof item.itemKey !== 'string' || item.itemKey.trim() === '') {
    throw new Error('Invalid item key');
  }
  if (!Array.isArray(item.rawImages)) {
    throw new Error('Invalid rawImages');
  }
  if (item.publishedAt !== undefined && item.publishedAt !== null && item.publishedAt !== '') {
    const d = new Date(item.publishedAt);
    if (isNaN(d.getTime())) {
      throw new Error('Invalid publishedAt');
    }
  }
}

function itemWriteValues(item, nowIso) {
  let publishedAtStr = '';
  if (item.publishedAt) {
    publishedAtStr = item.publishedAt instanceof Date ? item.publishedAt.toISOString() : String(item.publishedAt);
  }
  const publishedAtState = item.publishedAtState === 'known' || item.publishedAtState === 'unknown'
    ? item.publishedAtState
    : (publishedAtStr ? 'known' : 'unknown');
  const stamp = typeof nowIso === 'string' && nowIso !== ''
    ? nowIso
    : (typeof item.discoveredAt === 'string' && item.discoveredAt !== '' ? item.discoveredAt : null);
  return {
    itemKey: item.itemKey,
    canonicalId: item.canonicalId || '',
    contentHash: item.contentHash || '',
    title: item.title || '',
    descriptionHtml: item.descriptionHtml || '',
    link: item.link || '',
    publishedAtStr,
    publishedAtState,
    mediaType: item.mediaType || '',
    imageUrl: item.imageUrl || '',
    rawImagesJson: JSON.stringify(item.rawImages || []),
    discoveredAt: item.discoveredAt || stamp,
    stamp
  };
}

const LEASE_DB_NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

function leaseExistsClause() {
  return `EXISTS (
    SELECT 1 FROM generator_instances
    WHERE id = ?
      AND lease_owner = ?
      AND instance_version = ?
      AND status = 'active'
      AND lease_until > ${LEASE_DB_NOW}
  )`;
}

function leaseExistsParams(generatorId, lease) {
  return [generatorId, lease.owner, lease.instanceVersion];
}

async function loadItemIdentity(db, generatorId) {
  const { results } = await db.prepare(
    `SELECT id, item_key as itemKey, canonical_id as canonicalId
     FROM generator_items WHERE generator_id = ?`
  ).bind(generatorId).all();
  return results || [];
}

function matchExisting(index, item) {
  const canonicalId = item.canonicalId || '';
  if (canonicalId) {
    const byCanonical = index.byCanonical.get(canonicalId);
    if (byCanonical) return byCanonical;
  }
  return index.byKey.get(item.itemKey) || null;
}

function rememberIdentity(index, record) {
  if (record.canonicalId) index.byCanonical.set(record.canonicalId, record);
  if (record.itemKey) index.byKey.set(record.itemKey, record);
}

export async function saveItem(db, generatorId, item, options = {}) {
  if (!Number.isInteger(generatorId) || generatorId <= 0) {
    throw new Error('Invalid generator ID');
  }
  assertItem(item);
  const saved = await saveItems(db, generatorId, [item], options.retentionLimit || 100, {
    ...options,
    applyRetention: false
  });
  return saved > 0;
}

function prepareItemInsert(db, generatorId, item, { lease = null, nowIso = null, leaseNow = null } = {}) {
  const values = itemWriteValues(item, nowIso);
  const insertParams = [
    generatorId,
    values.itemKey,
    values.canonicalId,
    values.contentHash,
    values.title,
    values.descriptionHtml,
    values.link,
    values.publishedAtStr,
    values.publishedAtState,
    values.mediaType,
    values.imageUrl,
    values.rawImagesJson,
    values.discoveredAt,
    values.stamp,
    values.stamp,
    values.stamp,
    generatorId,
    values.canonicalId,
    values.canonicalId,
    values.itemKey
  ];
  let insertSql = `INSERT INTO generator_items (
      generator_id, item_key, canonical_id, content_hash, title,
      description_html, link, published_at, published_at_state, media_type, image_url,
      raw_images_json, discovered_at, persisted_at, rss_visible_at, fetched_at
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM generator_items
      WHERE generator_id = ?
        AND ((? <> '' AND canonical_id = ?) OR item_key = ?)
    )`;
  if (lease) {
    insertSql += ` AND ${leaseExistsClause()}`;
    insertParams.push(...leaseExistsParams(generatorId, lease));
  }
  return db.prepare(insertSql).bind(...insertParams);
}

function buildItemStatements(db, generatorId, items, identityRows, { lease = null, nowIso = null, leaseNow = null } = {}) {
  const index = {
    byCanonical: new Map(),
    byKey: new Map()
  };
  for (const row of identityRows) {
    rememberIdentity(index, {
      id: row.id,
      itemKey: row.itemKey,
      canonicalId: row.canonicalId || '',
      pending: false
    });
  }

  const statements = [];
  const insertIndexes = [];

  for (const item of items) {
    const values = itemWriteValues(item, nowIso);
    const match = matchExisting(index, item);
    if (match?.pending) {
      statements[match.statementIndex] = prepareItemInsert(db, generatorId, item, { lease, nowIso, leaseNow });
      match.item = item;
      match.itemKey = item.itemKey;
      match.canonicalId = item.canonicalId || '';
      rememberIdentity(index, match);
      continue;
    }
    if (match) {
      const params = [
        values.contentHash,
        values.title,
        values.descriptionHtml,
        values.link,
        values.publishedAtStr,
        values.publishedAtState,
        values.mediaType,
        values.imageUrl,
        values.rawImagesJson,
        values.stamp,
        values.stamp,
        values.discoveredAt,
        match.id,
        generatorId
      ];
      let sql = `UPDATE generator_items SET
          content_hash = ?,
          title = ?,
          description_html = ?,
          link = ?,
          published_at = ?,
          published_at_state = ?,
          media_type = ?,
          image_url = ?,
          raw_images_json = ?,
          persisted_at = ?,
          rss_visible_at = ?,
          discovered_at = COALESCE(discovered_at, ?)
        WHERE id = ? AND generator_id = ?`;
      if (lease) {
        sql += ` AND ${leaseExistsClause()}`;
        params.push(...leaseExistsParams(generatorId, lease));
      }
      statements.push(db.prepare(sql).bind(...params));
      continue;
    }

    insertIndexes.push(statements.length);
    statements.push(prepareItemInsert(db, generatorId, item, { lease, nowIso, leaseNow }));
    rememberIdentity(index, {
      id: null,
      itemKey: values.itemKey,
      canonicalId: values.canonicalId,
      pending: true,
      item,
      statementIndex: statements.length - 1
    });
  }

  return { statements, insertIndexes };
}

export async function saveItems(db, generatorId, items, retentionLimit = 100, options = {}) {
  if (!Number.isInteger(generatorId) || generatorId <= 0) {
    throw new Error('Invalid generator ID');
  }
  if (!Number.isInteger(retentionLimit) || retentionLimit <= 0) {
    throw new Error('Invalid retention limit');
  }
  if (!Array.isArray(items)) {
    throw new Error('Items must be an array');
  }
  if (items.length === 0) return 0;

  for (const item of items) assertItem(item);

  if (typeof db.batch !== 'function') {
    throw new Error('Database batch operation is not supported');
  }

  const identityRows = await loadItemIdentity(db, generatorId);
  const built = buildItemStatements(db, generatorId, items, identityRows, options);
  const statements = built.statements.slice();
  if (options.applyRetention !== false) {
    let retentionSql = `DELETE FROM generator_items
       WHERE generator_id = ?
         AND id NOT IN (
           SELECT id FROM generator_items
           WHERE generator_id = ?
           ORDER BY published_at DESC, fetched_at DESC, id DESC
           LIMIT ?
         )`;
    const retentionParams = [generatorId, generatorId, retentionLimit];
    if (options.lease) {
      retentionSql += ` AND ${leaseExistsClause()}`;
      retentionParams.push(...leaseExistsParams(generatorId, options.lease));
    }
    statements.push(db.prepare(retentionSql).bind(...retentionParams));
  }

  const results = await db.batch(statements);
  let insertedCount = 0;
  for (const index of built.insertIndexes) {
    insertedCount += results[index].meta?.changes || 0;
  }
  return insertedCount;
}

export async function getItems(db, generatorId, limit = 50) {
  const { results } = await db.prepare(
    `SELECT id, generator_id as generatorId, item_key as itemKey, canonical_id as canonicalId,
            content_hash as contentHash, title, description_html as descriptionHtml, link,
            published_at as publishedAt, published_at_state as publishedAtState,
            media_type as mediaType, image_url as imageUrl,
            raw_images_json as rawImagesJson, fetched_at as fetchedAt,
            discovered_at as discoveredAt, persisted_at as persistedAt,
            rss_visible_at as rssVisibleAt
     FROM generator_items
     WHERE generator_id = ?
     ORDER BY published_at DESC, fetched_at DESC, id DESC
     LIMIT ?`
  ).bind(generatorId, limit).all();

  return (results || []).map(row => ({
    id: row.id,
    generatorId: row.generatorId,
    itemKey: row.itemKey,
    canonicalId: row.canonicalId,
    contentHash: row.contentHash,
    title: row.title,
    descriptionHtml: row.descriptionHtml,
    link: row.link,
    publishedAt: row.publishedAt,
    publishedAtState: row.publishedAtState || 'unknown',
    mediaType: row.mediaType,
    imageUrl: row.imageUrl,
    rawImages: JSON.parse(row.rawImagesJson || '[]'),
    fetchedAt: row.fetchedAt,
    discoveredAt: row.discoveredAt ?? null,
    persistedAt: row.persistedAt ?? null,
    rssVisibleAt: row.rssVisibleAt ?? null
  }));
}

export async function claimLease(db, id, { owner, nowIso, leaseUntil, requireDue = true }) {
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('Invalid generator ID');
  }
  if (typeof owner !== 'string' || owner.trim() === '') {
    throw new Error('Invalid lease owner');
  }
  if (typeof nowIso !== 'string' || nowIso === '' || typeof leaseUntil !== 'string' || leaseUntil === '') {
    throw new Error('Invalid lease timestamp');
  }

  const dueClause = requireDue
    ? `AND (next_refresh_at IS NULL OR next_refresh_at = '' OR next_refresh_at <= ?)`
    : '';
  const params = [owner, leaseUntil, id];
  if (requireDue) params.push(nowIso);
  params.push(nowIso);
  const result = await db.prepare(
    `UPDATE generator_instances
     SET lease_owner = ?, lease_until = ?, updated_at = datetime('now')
     WHERE id = ?
       AND status = 'active'
       ${dueClause}
       AND (lease_until IS NULL OR lease_until = '' OR lease_until <= ?)`
  ).bind(...params).run();

  if (!result.meta.changes) return null;

  const instance = await getInstance(db, id);
  if (!instance || instance.leaseOwner !== owner || instance.status !== 'active') return null;
  return {
    owner,
    instanceVersion: instance.instanceVersion,
    leaseUntil: instance.leaseUntil,
    intervalMinutes: instance.intervalMinutes
  };
}

export async function releaseLease(db, id, lease) {
  if (!lease || typeof lease.owner !== 'string' || !Number.isInteger(lease.instanceVersion)) {
    return false;
  }
  const result = await db.prepare(
    `UPDATE generator_instances
     SET lease_owner = NULL, lease_until = NULL
     WHERE id = ? AND lease_owner = ? AND instance_version = ? AND status = 'active'`
  ).bind(id, lease.owner, lease.instanceVersion).run();
  return result.meta.changes > 0;
}

export async function commitRefresh(db, generatorId, {
  lease,
  nowIso,
  nextRefreshAt,
  statusUpdates,
  instanceStatus = null,
  items = null,
  retentionLimit = 100
}) {
  if (!Number.isInteger(generatorId) || generatorId <= 0) {
    throw new Error('Invalid generator ID');
  }
  if (!lease || typeof lease.owner !== 'string' || !Number.isInteger(lease.instanceVersion)) {
    throw new Error('commitRefresh requires a lease');
  }
  if (typeof nowIso !== 'string' || nowIso === '') {
    throw new Error('commitRefresh requires nowIso');
  }
  if (typeof db.batch !== 'function') {
    throw new Error('Database batch operation is not supported');
  }

  const statements = [];
  let insertIndexes = [];
  const recordedStatus = { ...(statusUpdates || {}) };
  if (Array.isArray(items)) {
    if (items.length > 0) {
      for (const item of items) assertItem(item);
      const identityRows = await loadItemIdentity(db, generatorId);
      const built = buildItemStatements(db, generatorId, items, identityRows, { lease, nowIso });
      insertIndexes = built.insertIndexes;
      statements.push(...built.statements);
      const retentionSql = `DELETE FROM generator_items
       WHERE generator_id = ?
         AND id NOT IN (
           SELECT id FROM generator_items
           WHERE generator_id = ?
           ORDER BY published_at DESC, fetched_at DESC, id DESC
           LIMIT ?
         ) AND ${leaseExistsClause()}`;
      statements.push(db.prepare(retentionSql).bind(
        generatorId,
        generatorId,
        retentionLimit,
        ...leaseExistsParams(generatorId, lease)
      ));
    }
    recordedStatus.lastNewCount = insertIndexes.length;
  }

  const stateIndex = statements.length;
  const stateStatements = buildLeasedStateStatements(db, generatorId, {
    lease,
    nowIso,
    nextRefreshAt,
    statusUpdates: recordedStatus,
    instanceStatus
  });
  statements.push(...stateStatements);

  let results;
  try {
    results = await db.batch(statements);
  } catch (err) {
    if (isLeaseBatchRollback(err)) {
      return { committed: false, insertedCount: 0 };
    }
    throw err;
  }
  let insertedCount = 0;
  for (const index of insertIndexes) {
    insertedCount += results[index].meta?.changes || 0;
  }
  return {
    committed: results[stateIndex + 1].meta.changes > 0,
    insertedCount
  };
}

function isLeaseBatchRollback(err) {
  const message = String(err?.message || err?.cause?.message || err);
  return message.includes('NOT NULL constraint failed: generator_instances.status');
}

function buildLeasedStateStatements(db, id, { lease, nowIso, nextRefreshAt, statusUpdates, instanceStatus }) {
  if (instanceStatus !== null && instanceStatus !== undefined) {
    assertStatus(instanceStatus);
  }

  const allowedFields = {
    lastAttemptAt: 'last_attempt_at',
    lastSuccessAt: 'last_success_at',
    lastResult: 'last_result',
    lastError: 'last_error',
    consecutiveFailures: 'consecutive_failures',
    lastItemCount: 'last_item_count',
    lastNewCount: 'last_new_count',
    lastDurationMs: 'last_duration_ms',
    lastAlertedFailureCount: 'last_alerted_failure_count'
  };
  const statusFields = [];
  const statusParams = [];
  for (const [key, val] of Object.entries(statusUpdates || {})) {
    if (!Object.hasOwn(allowedFields, key)) {
      throw new Error(`Invalid status field: ${key}`);
    }
    statusFields.push(`${allowedFields[key]} = ?`);
    let boundVal = val;
    if (boundVal instanceof Date) {
      if (isNaN(boundVal.getTime())) throw new Error(`Invalid Date object for field ${key}`);
      boundVal = boundVal.toISOString();
    }
    if (key === 'lastResult' && !LAST_RESULTS.has(boundVal)) {
      throw new Error(`Invalid lastResult value: ${boundVal}`);
    }
    if (['consecutiveFailures', 'lastItemCount', 'lastNewCount', 'lastDurationMs', 'lastAlertedFailureCount'].includes(key)) {
      if (boundVal !== null && boundVal !== undefined && (!Number.isInteger(boundVal) || boundVal < 0)) {
        throw new Error(`Invalid numeric value for field ${key}: ${boundVal}`);
      }
    }
    statusParams.push(boundVal);
  }
  statusFields.push("updated_at = datetime('now')");
  statusParams.push(id, ...leaseExistsParams(id, lease));
  const statusSql = `UPDATE generator_status SET ${statusFields.join(', ')} WHERE generator_id = ? AND ${leaseExistsClause()}`;

  let nextRefreshAtStr = null;
  if (nextRefreshAt instanceof Date) {
    if (isNaN(nextRefreshAt.getTime())) throw new Error('Invalid nextRefreshAt Date');
    nextRefreshAtStr = nextRefreshAt.toISOString();
  } else if (typeof nextRefreshAt === 'string') {
    if (isNaN(new Date(nextRefreshAt).getTime())) throw new Error('Invalid nextRefreshAt date string');
    nextRefreshAtStr = nextRefreshAt;
  } else if (nextRefreshAt !== null && nextRefreshAt !== undefined) {
    throw new Error('Invalid nextRefreshAt value type');
  }

  const held = `lease_owner = ? AND instance_version = ? AND status = 'active' AND lease_until > ${LEASE_DB_NOW}`;
  const statusExpr = instanceStatus !== null && instanceStatus !== undefined ? '?' : 'status';
  const instanceSql = `UPDATE generator_instances SET
      next_refresh_at = CASE WHEN ${held} THEN ? ELSE next_refresh_at END,
      lease_owner = CASE WHEN ${held} THEN NULL ELSE lease_owner END,
      lease_until = CASE WHEN ${held} THEN NULL ELSE lease_until END,
      status = CASE WHEN ${held} THEN ${statusExpr} ELSE NULL END,
      updated_at = datetime('now')
    WHERE id = ?`;
  const heldParams = [lease.owner, lease.instanceVersion];
  const instanceParams = [
    ...heldParams,
    nextRefreshAtStr,
    ...heldParams,
    ...heldParams
  ];
  if (instanceStatus !== null && instanceStatus !== undefined) {
    instanceParams.push(...heldParams, instanceStatus);
  } else {
    instanceParams.push(...heldParams);
  }
  instanceParams.push(id);

  return [
    db.prepare(statusSql).bind(...statusParams),
    db.prepare(instanceSql).bind(...instanceParams)
  ];
}
