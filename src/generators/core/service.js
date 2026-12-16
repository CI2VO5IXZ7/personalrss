import { normalizeGeneratorItem } from './contract.js';
import { redactText } from '../../security/url.js';
import {
  FETCH_ERROR,
  BudgetExceededError,
  LeaseBusyError,
  LeaseLostError,
  ProviderFetchError,
  RefreshOutcomeError,
  isBudgetError
} from './errors.js';
import { DEFAULT_LEASE_MS, SUGGESTED_SOCIAL_INTERVAL_MINUTES } from './scheduler.js';

export class GeneratorService {
  constructor(registry, repository, renderer, clock) {
    if (registry && typeof registry === 'object' && !registry.get && registry.registry) {
      const opts = registry;
      this.registry = opts.registry;
      this.repository = opts.repository;
      this.renderer = opts.renderer;
      this.clock = opts.clock;
    } else {
      this.registry = registry;
      this.repository = repository;
      this.renderer = renderer;
      this.clock = clock;
    }
    if (!this.clock) {
      this.clock = { now: () => new Date() };
    }
    if (!this.registry) {
      throw new Error('Registry is required');
    }
    if (!this.repository) {
      throw new Error('Repository is required');
    }
    if (!this.renderer) {
      throw new Error('Renderer is required');
    }
  }

  async create(db, type, instanceKey, config, displayName) {
    const provider = this.registry.get(type);
    if (!provider) {
      throw new Error(`Unsupported generator provider type: ${type}`);
    }

    const context = { db, instanceKey };
    const validatedConfig = await provider.validateConfig(config, context);
    const finalConfig = validatedConfig !== undefined ? validatedConfig : config;
    const requestedInterval = arguments[5]?.intervalMinutes;
    const intervalMinutes = requestedInterval === undefined
      ? resolveInterval(provider.defaultIntervalMinutes, SUGGESTED_SOCIAL_INTERVAL_MINUTES)
      : resolveInterval(requestedInterval, 1);
    if (intervalMinutes > 1440) {
      throw new Error('intervalMinutes exceeds 1440');
    }
    const storedConfig = sanitizeProviderConfig(provider, finalConfig);

    try {
      return await this.repository.createInstance(db, {
        providerType: type,
        instanceKey,
        displayName,
        config: storedConfig,
        intervalMinutes
      });
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(err?.message || '')) {
        const duplicate = new Error('Generator already exists');
        duplicate.code = 'duplicate';
        throw duplicate;
      }
      throw err;
    }
  }

  describeProviders() {
    return this.registry.list().map(provider => ({
      type: provider.type,
      displayName: provider.displayName,
      defaultIntervalMinutes: provider.defaultIntervalMinutes || SUGGESTED_SOCIAL_INTERVAL_MINUTES,
      intervalMin: 1,
      intervalMax: 1440,
      fields: provider.adminFields || [{ key: 'instanceKey', label: '账号', required: true, editable: false }],
      credentialHealth: 'unknown'
    }));
  }

  async listForAdmin(db) {
    const generators = await this.repository.listAdminInstances(db);
    const summary = { active: 0, paused: 0, attention: 0, total: generators.length };
    for (const generator of generators) {
      if (generator.status === 'active') summary.active += 1;
      else if (generator.status === 'paused') summary.paused += 1;
      else if (generator.status === 'attention') summary.attention += 1;
    }
    return { generators, summary };
  }

  async updateSettings(db, id, { displayName, intervalMinutes, config } = {}) {
    const instance = await this.repository.getInstance(db, id);
    if (!instance) return null;
    const provider = this.registry.get(instance.providerType);
    if (!provider) {
      throw new Error(`Unsupported provider type: ${instance.providerType}`);
    }
    const updates = {};
    if (displayName !== undefined) updates.displayName = displayName;
    if (intervalMinutes !== undefined) {
      const minutes = resolveInterval(intervalMinutes, 1);
      if (minutes > 1440) throw new Error('intervalMinutes exceeds 1440');
      updates.intervalMinutes = minutes;
    }
    if (config !== undefined) {
      const merged = { ...instance.config, ...sanitizeProviderConfig(provider, config) };
      const validated = await provider.validateConfig(merged, { db, instanceKey: instance.instanceKey });
      updates.config = sanitizeProviderConfig(provider, validated !== undefined ? validated : merged);
    }
    if (Object.keys(updates).length === 0) return instance;
    const updated = await this.repository.updateInstance(db, id, updates);
    return updated ? this.repository.getInstance(db, id) : null;
  }

  async listStoredItems(db, id, limit = 20) {
    const instance = await this.repository.getInstance(db, id);
    if (!instance) return null;
    const capped = Math.min(Math.max(limit, 1), 20);
    const items = await this.repository.getItems(db, id, capped);
    return items.map(item => ({
      id: item.id,
      title: item.title || '',
      link: item.link || '',
      publishedAt: item.publishedAt || '',
      publishedAtState: item.publishedAtState || 'unknown',
      discoveredAt: item.discoveredAt || null
    }));
  }

  async validateDraft(type, instanceKey, config, context = {}) {
    const provider = this.registry.get(type);
    if (!provider) {
      throw new Error(`Unsupported generator provider type: ${type}`);
    }
    const validated = await provider.validateConfig(sanitizeProviderConfig(provider, config), { instanceKey });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const draft = {
        providerType: provider.type,
        instanceKey,
        displayName: '',
        config: validated,
        status: 'active'
      };
      const fetched = await provider.fetchItems(draft, { ...context, signal: controller.signal });
      if (!fetched || typeof fetched !== 'object' || Array.isArray(fetched) || !Array.isArray(fetched.items)) {
        const malformed = new Error('Provider contract error: fetchItems result must contain an items array');
        malformed.code = 'bad_request';
        throw malformed;
      }
      const emptyKind = classifyEmpty(fetched);
      if (emptyKind === 'anomalous' || emptyKind === 'unattested') {
        throw new RefreshOutcomeError(
          emptyKind === 'anomalous' ? 'anomalous empty result' : 'unattested empty result',
          { category: emptyKind === 'anomalous' ? FETCH_ERROR.ANOMALOUS_EMPTY : FETCH_ERROR.UNATTESTED_EMPTY }
        );
      }
      const rawItems = Array.isArray(fetched?.items) ? fetched.items.slice(0, 3) : [];
      return {
        ok: true,
        persisted: false,
        emptyClass: emptyKind === 'legitimate' ? 'legitimate' : 'items',
        preview: rawItems.map(item => ({
          title: String(item?.title || item?.shortcode || item?.id || '').slice(0, 140)
        }))
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async list(db, filters = {}) {
    return await this.repository.listInstances(db, filters);
  }

  async get(db, id) {
    return await this.repository.getInstance(db, id);
  }

  async pause(db, id) {
    return await this.repository.updateInstance(db, id, { status: 'paused' });
  }

  async resume(db, id) {
    return await this.repository.updateInstance(db, id, { status: 'active', nextRefreshAt: null });
  }

  async remove(db, id) {
    return await this.repository.deleteInstance(db, id);
  }

  async refresh(db, id, options = {}) {
    if (options.intervalMinutes !== undefined) {
      resolveInterval(options.intervalMinutes, 1);
    }

    const retentionLimit = options.retentionLimit ?? 100;
    if (!Number.isInteger(retentionLimit) || retentionLimit <= 0) {
      throw new Error('retentionLimit must be a positive integer');
    }

    let instance = await this.repository.getInstance(db, id);
    if (!instance) {
      throw new Error(`Instance not found: ${id}`);
    }
    if (instance.status !== 'active') {
      throw new Error(`Instance is not refreshable: ${instance.status}`);
    }

    const context = options.context || { db };
    const random = typeof options.random === 'function'
      ? options.random
      : (typeof context.random === 'function' ? context.random : Math.random);

    if (typeof options.beforeClaim === 'function') {
      await options.beforeClaim(instance);
    }

    const lease = options.lease || await this.repository.claimLease(db, id, {
      owner: options.leaseOwner || `manual:${id}:${this.clock.now().toISOString()}`,
      nowIso: this.clock.now().toISOString(),
      leaseUntil: new Date(Date.now() + (options.leaseMs ?? DEFAULT_LEASE_MS)).toISOString(),
      requireDue: false
    });
    if (!lease) {
      throw new LeaseBusyError(id);
    }

    instance = await this.repository.getInstance(db, id);
    if (!instance || instance.status !== 'active' || instance.leaseOwner !== lease.owner || instance.instanceVersion !== lease.instanceVersion) {
      throw new LeaseLostError();
    }
    const provider = this.registry.get(instance.providerType);
    if (!provider) {
      throw new Error(`Unsupported provider type: ${instance.providerType}`);
    }
    const intervalMinutes = resolveInterval(instance.intervalMinutes, SUGGESTED_SOCIAL_INTERVAL_MINUTES);

    const startedAt = this.clock.now();
    const startTime = startedAt.getTime();
    const attemptTime = new Date(startTime);
    const scheduledAtMs = Number.isFinite(options.scheduledAtMs) ? options.scheduledAtMs : startTime;
    let phase = 'fetch';

    try {
      throwIfBudgetAborted(context.signal);
      const fetchResult = await provider.fetchItems(instance, context);
      throwIfBudgetAborted(context.signal);
      if (!fetchResult || typeof fetchResult !== 'object' || Array.isArray(fetchResult)) {
        throw new Error('Provider contract error: fetchItems must return a plain object');
      }
      if (!Array.isArray(fetchResult.items)) {
        throw new Error('Provider contract error: fetchItems result must contain an items array');
      }

      phase = 'commit';
      const emptyKind = classifyEmpty(fetchResult);
      if (emptyKind === 'anomalous' || emptyKind === 'unattested') {
        const category = emptyKind === 'anomalous'
          ? FETCH_ERROR.ANOMALOUS_EMPTY
          : FETCH_ERROR.UNATTESTED_EMPTY;
        await this.recordOutcome(db, id, lease, {
          attemptTime,
          startTime,
          random,
          intervalMinutes,
          category,
          error: new Error(emptyKind === 'anomalous' ? 'anomalous empty result' : 'unattested empty result')
        });
        throw new RefreshOutcomeError(
          emptyKind === 'anomalous' ? 'anomalous empty result' : 'unattested empty result',
          { category }
        );
      }

      const normalizedItems = [];
      for (const rawItem of fetchResult.items) {
        throwIfBudgetAborted(context.signal);
        let normalized = provider.normalizeItem(rawItem, instance, context);
        if (normalized instanceof Promise || (normalized && typeof normalized.then === 'function')) {
          normalized = await normalized;
        }
        const guarded = normalizeGeneratorItem(normalized);
        guarded.discoveredAt = attemptTime.toISOString();
        guarded.publishedAtState = guarded.publishedAt ? 'known' : 'unknown';
        normalizedItems.push(guarded);
      }

      const completedAt = this.clock.now();
      const duration = completedAt.getTime() - startTime;
      const nextRefreshAt = nextHealthyRefreshAt({
        previousDueAt: instance.nextRefreshAt,
        scheduledAtMs,
        startedAtMs: startTime,
        completedAtMs: completedAt.getTime(),
        intervalMs: intervalMinutes * 60 * 1000
      });
      const committed = await this.repository.commitRefresh(db, id, {
        lease,
        nowIso: completedAt.toISOString(),
        nextRefreshAt,
        retentionLimit,
        items: normalizedItems,
        statusUpdates: {
          lastAttemptAt: attemptTime,
          lastSuccessAt: completedAt,
          lastResult: normalizedItems.length === 0 ? 'empty' : 'success',
          lastError: '',
          consecutiveFailures: 0,
          lastItemCount: normalizedItems.length,
          lastNewCount: 0,
          lastDurationMs: duration
        }
      });
      if (!committed.committed) throw new LeaseLostError();

      const result = {
        itemCount: normalizedItems.length,
        newCount: committed.insertedCount
      };
      if (fetchResult.meta !== undefined) result.meta = fetchResult.meta;
      return result;
    } catch (err) {
      if (isBudgetError(err)) {
        await this.repository.releaseLease(db, id, lease);
        throw err instanceof BudgetExceededError ? err : new BudgetExceededError(err.message);
      }
      if (phase === 'commit' || err instanceof LeaseLostError || err instanceof LeaseBusyError || err instanceof RefreshOutcomeError) {
        throw err;
      }
      const classified = classifyError(err);
      try {
        await this.recordOutcome(db, id, lease, {
          attemptTime,
          startTime,
          random,
          intervalMinutes,
          category: classified.category,
          retryAfterSeconds: classified.retryAfterSeconds,
          error: err
        });
      } catch (writeErr) {
        if (writeErr instanceof LeaseLostError) throw writeErr;
        throw err;
      }
      throw err;
    }
  }

  async recordOutcome(db, id, lease, { attemptTime, startTime, random, intervalMinutes, category, retryAfterSeconds, error }) {
    const currentStatus = await this.repository.getStatus(db, id);
    const consecutiveFailures = (currentStatus?.consecutiveFailures || 0) + 1;
    const now = this.clock.now();
    const duration = now.getTime() - startTime;
    const cleanError = redactText(error?.message || String(error || ''));
    let lastResult = 'error';
    let nextRefreshAt = new Date(now.getTime() + backoffMs(intervalMinutes, consecutiveFailures, random));
    let instanceStatus = null;

    if (category === FETCH_ERROR.RESTRICTED) {
      lastResult = 'restricted';
      instanceStatus = 'attention';
      nextRefreshAt = null;
    } else if (category === FETCH_ERROR.RATE_LIMITED) {
      lastResult = 'rate_limited';
      if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
        nextRefreshAt = new Date(now.getTime() + Math.round(retryAfterSeconds * 1000));
      }
    } else     if (category === FETCH_ERROR.ANOMALOUS_EMPTY) {
      lastResult = 'invalid_empty';
    } else if (category === FETCH_ERROR.UNATTESTED_EMPTY) {
      lastResult = 'unattested_empty';
    }

    const committed = await this.repository.commitRefresh(db, id, {
      lease,
      nowIso: now.toISOString(),
      nextRefreshAt,
      instanceStatus,
      items: null,
      statusUpdates: {
        lastAttemptAt: attemptTime,
        lastResult,
        lastError: cleanError,
        consecutiveFailures,
        lastDurationMs: duration
      }
    });
    if (!committed.committed) throw new LeaseLostError();
  }

  async getFeed(db, id, feedUrl) {
    const instance = await this.repository.getInstance(db, id);
    if (!instance) {
      return null;
    }

    const provider = this.registry.get(instance.providerType);
    if (!provider) {
      return null;
    }

    const context = { db };
    const feedMeta = await provider.buildFeedMeta(instance, context);
    const items = await this.repository.getItems(db, id, 50);

    return this.renderer.renderRssFeed(feedMeta, items, feedUrl);
  }
}

export function nextHealthyRefreshAt({
  previousDueAt,
  scheduledAtMs,
  startedAtMs,
  completedAtMs,
  intervalMs
}) {
  let anchorMs = startedAtMs;
  const dueMs = typeof previousDueAt === 'string' && previousDueAt !== ''
    ? Date.parse(previousDueAt)
    : NaN;
  if (!Number.isNaN(dueMs) && dueMs <= startedAtMs) {
    anchorMs = dueMs;
  } else if (Number.isFinite(scheduledAtMs)) {
    anchorMs = scheduledAtMs;
  }
  const gridMs = Math.floor(anchorMs / intervalMs) * intervalMs;
  let next = gridMs + intervalMs;
  if (next <= completedAtMs) {
    const steps = Math.floor((completedAtMs - gridMs) / intervalMs) + 1;
    next = gridMs + steps * intervalMs;
    if (next <= completedAtMs) next += intervalMs;
  }
  return new Date(next);
}

function throwIfBudgetAborted(signal) {
  if (signal?.aborted) {
    throw new BudgetExceededError('Refresh aborted because the time budget elapsed');
  }
}

function sanitizeProviderConfig(provider, config) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  if (!provider.allowedConfigKeys) return source;
  const allowed = new Set(provider.allowedConfigKeys);
  const stored = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'configVersion') continue;
    if (!allowed.has(key)) {
      const err = new Error(`Unknown config field: ${key}`);
      err.code = 'unknown_field';
      throw err;
    }
    stored[key] = value;
  }
  if (source.publicAccessConfirmed === true) stored.publicAccessConfirmed = true;
  return stored;
}

function resolveInterval(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('intervalMinutes must be a positive integer');
  }
  return value;
}

function backoffMs(intervalMinutes, consecutiveFailures, random) {
  const shift = Math.min(Math.max(consecutiveFailures - 1, 0), 5);
  const baseMs = intervalMinutes * 60 * 1000 * (2 ** shift);
  const unit = typeof random === 'function' ? random() : 0.5;
  const jitterMs = Math.floor((unit - 0.5) * baseMs * 0.2);
  return Math.max(intervalMinutes * 60 * 1000, baseMs + jitterMs);
}

function classifyEmpty(fetchResult) {
  if (!Array.isArray(fetchResult?.items) || fetchResult.items.length > 0) return 'items';
  const reason = fetchResult.meta?.emptyReason;
  const emptyClass = fetchResult.meta?.emptyClass;
  if (reason === 'anomalous' || emptyClass === 'anomalous' || emptyClass === 'anomalous_empty') {
    return 'anomalous';
  }
  if (emptyClass === 'legitimate' || reason === 'legitimate' || reason === 'no_posts') {
    return 'legitimate';
  }
  return 'unattested';
}

function classifyError(err) {
  if (err instanceof ProviderFetchError) {
    return {
      category: err.category || FETCH_ERROR.TRANSIENT,
      retryAfterSeconds: err.retryAfterSeconds
    };
  }
  const status = Number.isInteger(err?.status) ? err.status : null;
  if (status === 429) {
    return { category: FETCH_ERROR.RATE_LIMITED, retryAfterSeconds: err.retryAfterSeconds ?? null };
  }
  if (status === 401 || status === 403) {
    return { category: FETCH_ERROR.RESTRICTED, retryAfterSeconds: null };
  }
  return { category: FETCH_ERROR.TRANSIENT, retryAfterSeconds: null };
}
