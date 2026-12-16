import { redactText } from '../../security/url.js';
import { LeaseLostError } from './errors.js';

// Suggested poll interval for a healthy social source. This is not a measured
// P95 and is not a claim that every source is fetched once a minute.
export const SUGGESTED_SOCIAL_INTERVAL_MINUTES = 1;
export const DEFAULT_LEASE_MS = 90_000;
export const DEFAULT_BATCH_LIMIT = 100;

function assertPositiveInt(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

function leaseIsActive(instance, nowIso) {
  return typeof instance.leaseUntil === 'string' && instance.leaseUntil !== '' && instance.leaseUntil > nowIso;
}

function skipRecord(instance, reason) {
  return {
    id: instance.id,
    providerType: instance.providerType,
    instanceKey: instance.instanceKey,
    reason
  };
}

function countReasons(skips) {
  const counts = {};
  for (const skip of skips) {
    counts[skip.reason] = (counts[skip.reason] || 0) + 1;
  }
  return counts;
}

export function planDueWork(instances, {
  globalConcurrency,
  perPlatformConcurrency,
  batchLimit,
  nowIso,
  isRegistered = () => true
}) {
  const limit = batchLimit;
  const selected = [];
  const skips = [];
  const platformCounts = new Map();

  const candidates = [];
  for (const instance of instances) {
    if (!isRegistered(instance.providerType)) {
      skips.push(skipRecord(instance, 'unregistered_provider'));
      continue;
    }
    if (leaseIsActive(instance, nowIso)) {
      skips.push(skipRecord(instance, 'lease_held'));
      continue;
    }
    candidates.push(instance);
  }

  for (const instance of candidates) {
    const used = platformCounts.get(instance.providerType) || 0;
    if (selected.length >= limit) {
      const reason = used >= perPlatformConcurrency
        ? 'over_platform_concurrency'
        : 'over_global_concurrency';
      skips.push(skipRecord(instance, reason));
      continue;
    }
    if (used >= perPlatformConcurrency) {
      skips.push(skipRecord(instance, 'over_platform_concurrency'));
      continue;
    }
    selected.push(instance);
    platformCounts.set(instance.providerType, used + 1);
  }

  const backlog = skips.filter(skip =>
    skip.reason === 'over_global_concurrency' || skip.reason === 'over_platform_concurrency'
  ).length;

  return {
    selected,
    skips,
    skipCounts: countReasons(skips),
    backlog,
    inFlight: skips.filter(skip => skip.reason === 'lease_held').length
  };
}

async function runWithConcurrency(concurrency, tasks) {
  const results = [];
  const executing = [];
  for (const task of tasks) {
    const p = Promise.resolve().then(() => task());
    results.push(p);
    if (concurrency < tasks.length) {
      const e = p.then(() => executing.splice(executing.indexOf(e), 1));
      executing.push(e);
      if (executing.length >= concurrency) {
        await Promise.race(executing);
      }
    }
  }
  return Promise.all(results);
}

function emptySummary(concurrency, perPlatformConcurrency) {
  return {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    rejected: 0,
    errorsRedacted: [],
    concurrency: { global: concurrency, perPlatform: perPlatformConcurrency },
    skips: [],
    skipCounts: {},
    backlog: 0,
    inFlight: 0,
    claimed: 0
  };
}

export async function runDueGenerators(db, service, options = {}) {
  const concurrency = options.concurrency ?? 3;
  assertPositiveInt(concurrency, 'concurrency');

  const perPlatformConcurrency = options.perPlatformConcurrency ?? (options.batchLimit ?? DEFAULT_BATCH_LIMIT);
  assertPositiveInt(perPlatformConcurrency, 'perPlatformConcurrency');

  const batchLimit = options.batchLimit ?? DEFAULT_BATCH_LIMIT;
  assertPositiveInt(batchLimit, 'batchLimit');

  if (options.intervalMinutes !== undefined) {
    assertPositiveInt(options.intervalMinutes, 'intervalMinutes');
  }

  const retentionLimit = options.retentionLimit ?? 100;
  assertPositiveInt(retentionLimit, 'retentionLimit');

  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  assertPositiveInt(leaseMs, 'leaseMs');

  const context = options.context || { db };
  const now = options.now ? new Date(options.now) : service.clock.now();
  const nowIso = now.toISOString();
  const workerId = options.workerId || `worker-${nowIso}`;

  const dueInstances = await service.repository.getDueInstances(db, nowIso);
  if (!Array.isArray(dueInstances)) {
    throw new Error('due results must be an array');
  }

  const plan = planDueWork(dueInstances, {
    globalConcurrency: concurrency,
    perPlatformConcurrency,
    batchLimit,
    nowIso,
    isRegistered: (type) => service.registry.has(type)
  });

  const summary = emptySummary(concurrency, perPlatformConcurrency);
  summary.skips = plan.skips.slice();
  summary.skipCounts = { ...plan.skipCounts };
  summary.backlog = plan.backlog;
  summary.inFlight = plan.inFlight;

  if (plan.selected.length === 0) {
    return summary;
  }

  const tasks = plan.selected.map(instance => async () => {
    const owner = `${workerId}:${instance.id}`;
    const leaseUntil = new Date(service.clock.now().getTime() + leaseMs).toISOString();
    const claimNow = service.clock.now().toISOString();
    const lease = await service.repository.claimLease(db, instance.id, {
      owner,
      nowIso: claimNow,
      leaseUntil
    });
    if (!lease) {
      summary.skips.push(skipRecord(instance, 'claim_lost'));
      summary.skipCounts.claim_lost = (summary.skipCounts.claim_lost || 0) + 1;
      return;
    }
    summary.claimed += 1;
    summary.attempted += 1;
    try {
      await service.refresh(db, instance.id, {
        lease,
        retentionLimit,
        random: options.random,
        context: { ...context }
      });
      summary.succeeded += 1;
    } catch (err) {
      if (err instanceof LeaseLostError || err?.code === 'lease_lost') {
        summary.rejected += 1;
        summary.skips.push(skipRecord(instance, 'commit_rejected'));
        summary.skipCounts.commit_rejected = (summary.skipCounts.commit_rejected || 0) + 1;
        return;
      }
      summary.failed += 1;
      summary.errorsRedacted.push({
        id: instance.id,
        providerType: instance.providerType,
        instanceKey: instance.instanceKey,
        error: redactText(err.message || String(err))
      });
    }
  });

  await runWithConcurrency(concurrency, tasks);
  return summary;
}
