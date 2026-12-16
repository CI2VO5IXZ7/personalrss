import { normalizeGeneratorItem } from './contract.js';
import { redactText } from '../../security/url.js';
import {
  FETCH_ERROR,
  LeaseBusyError,
  LeaseLostError,
  ProviderFetchError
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
    const intervalMinutes = resolveInterval(provider.defaultIntervalMinutes, SUGGESTED_SOCIAL_INTERVAL_MINUTES);

    return await this.repository.createInstance(db, {
      providerType: type,
      instanceKey,
      displayName,
      config: finalConfig,
      intervalMinutes
    });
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

    const instance = await this.repository.getInstance(db, id);
    if (!instance) {
      throw new Error(`Instance not found: ${id}`);
    }
    if (instance.status !== 'active') {
      throw new Error(`Instance is not refreshable: ${instance.status}`);
    }

    const provider = this.registry.get(instance.providerType);
    if (!provider) {
      throw new Error(`Unsupported provider type: ${instance.providerType}`);
    }

    const intervalMinutes = resolveInterval(instance.intervalMinutes, SUGGESTED_SOCIAL_INTERVAL_MINUTES);
    const context = options.context || { db };
    const random = typeof options.random === 'function'
      ? options.random
      : (typeof context.random === 'function' ? context.random : Math.random);

    const lease = options.lease || await this.repository.claimLease(db, id, {
      owner: options.leaseOwner || `manual:${id}:${this.clock.now().toISOString()}`,
      nowIso: this.clock.now().toISOString(),
      leaseUntil: new Date(this.clock.now().getTime() + (options.leaseMs ?? DEFAULT_LEASE_MS)).toISOString(),
      requireDue: false
    });
    if (!lease) {
      throw new LeaseBusyError(id);
    }

    const startTime = this.clock.now().getTime();
    const attemptTime = new Date(startTime);
    let phase = 'fetch';

    try {
      const fetchResult = await provider.fetchItems(instance, context);
      if (!fetchResult || typeof fetchResult !== 'object' || Array.isArray(fetchResult)) {
        throw new Error('Provider contract error: fetchItems must return a plain object');
      }
      if (!Array.isArray(fetchResult.items)) {
        throw new Error('Provider contract error: fetchItems result must contain an items array');
      }

      phase = 'commit';
      if (isAnomalousEmpty(fetchResult)) {
        await this.recordOutcome(db, id, lease, {
          attemptTime,
          startTime,
          random,
          intervalMinutes,
          category: FETCH_ERROR.ANOMALOUS_EMPTY,
          error: new Error('anomalous empty result')
        });
        return { itemCount: 0, newCount: 0, meta: fetchResult.meta };
      }

      const normalizedItems = [];
      for (const rawItem of fetchResult.items) {
        let normalized = provider.normalizeItem(rawItem, instance, context);
        if (normalized instanceof Promise || (normalized && typeof normalized.then === 'function')) {
          normalized = await normalized;
        }
        const guarded = normalizeGeneratorItem(normalized);
        guarded.discoveredAt = attemptTime.toISOString();
        guarded.publishedAtState = guarded.publishedAt ? 'known' : 'unknown';
        normalizedItems.push(guarded);
      }

      const now = this.clock.now();
      const duration = now.getTime() - startTime;
      const committed = await this.repository.commitRefresh(db, id, {
        lease,
        nowIso: now.toISOString(),
        nextRefreshAt: new Date(now.getTime() + intervalMinutes * 60 * 1000),
        retentionLimit,
        items: normalizedItems,
        statusUpdates: {
          lastAttemptAt: attemptTime,
          lastSuccessAt: now,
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
      if (phase === 'commit' || err instanceof LeaseLostError || err instanceof LeaseBusyError) {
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
    } else if (category === FETCH_ERROR.ANOMALOUS_EMPTY) {
      lastResult = 'invalid_empty';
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

function isAnomalousEmpty(fetchResult) {
  const reason = fetchResult?.meta?.emptyReason;
  const emptyClass = fetchResult?.meta?.emptyClass;
  return reason === 'anomalous' || emptyClass === 'anomalous' || emptyClass === 'anomalous_empty';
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
