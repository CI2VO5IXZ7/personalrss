// Instagram 抓取 — 使用官方内部 API。
// 注意：该接口是非公开接口，Instagram 会对 Cloudflare/机房 IP 做 401/429 风控。
// 因此这里必须低频、低并发，并对临时风控做短退避重试；不要把失败冒充为空结果。

import { escapeHtml } from '../../../html.js';
import { FETCH_ERROR, ProviderFetchError } from '../../core/errors.js';

export const IG_BASE = 'https://www.instagram.com';
export const IG_APP_ID = '936619743392459';

export const IG_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Accept': '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'x-ig-app-id': IG_APP_ID,
  'Referer': 'https://www.instagram.com/',
  'Origin': 'https://www.instagram.com',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors'
};

export const RETRYABLE_HTTP_STATUS = new Set([500, 502, 503, 504]);
const SHORT_RETRY_AFTER_SECONDS = 2;
export const DEFAULT_MAX_ATTEMPTS = 3;

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function pause(sleep, ms, signal) {
  throwIfAborted(signal);
  if (!(ms > 0)) return;
  if (sleep === defaultSleep) {
    await defaultSleep(ms, signal);
    return;
  }
  let onAbort;
  try {
    await Promise.race([
      Promise.resolve(sleep(ms)),
      new Promise((_, reject) => {
        onAbort = () => reject(abortError());
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      })
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

function defaultGetRandom() {
  return Math.random();
}

export function retryDelayMs(attempt, getRandom = defaultGetRandom) {
  // Cloudflare Worker 里不能长时间阻塞；只做短退避，主要错开并发峰值。
  return 800 * attempt + Math.floor(getRandom() * 500);
}

function resolveDeps(deps = {}) {
  if (deps !== undefined && (typeof deps !== 'object' || deps === null || Array.isArray(deps))) {
    throw new Error('Invalid deps: must be a plain object or undefined');
  }

  const fetch = deps?.fetch ?? globalThis.fetch;
  const sleep = deps?.sleep ?? defaultSleep;
  const getRandom = deps?.getRandom ?? defaultGetRandom;

  if (typeof fetch !== 'function') {
    throw new Error('fetch must be a function');
  }
  if (typeof sleep !== 'function') {
    throw new Error('sleep must be a function');
  }
  if (typeof getRandom !== 'function') {
    throw new Error('getRandom must be a function');
  }

  let maxAttempts = deps?.maxAttempts;
  if (maxAttempts === undefined) {
    maxAttempts = DEFAULT_MAX_ATTEMPTS;
  } else if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw new Error('maxAttempts must be a positive integer');
  }

  return { fetch, sleep, getRandom, maxAttempts, signal: deps?.signal };
}

function readRetryAfterSeconds(response) {
  const raw = response?.headers?.get?.('retry-after');
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (trimmed === '') return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, Math.ceil((parsed - Date.now()) / 1000));
}

async function fetchInstagramJson(url, options, deps = {}) {
  const { fetch, sleep, getRandom, maxAttempts, signal } = resolveDeps(deps);
  const requestOptions = signal ? { ...options, signal } : options;

  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfAborted(signal);
    const resp = await fetch(url, requestOptions);

    if (resp.ok) {
      return resp.json();
    }

    if (resp.status === 401 || resp.status === 403) {
      throw new ProviderFetchError(`Instagram API HTTP ${resp.status}`, {
        category: FETCH_ERROR.RESTRICTED,
        status: resp.status
      });
    }

    if (resp.status === 429) {
      const retryAfterSeconds = readRetryAfterSeconds(resp);
      const tooLongToWaitHere = retryAfterSeconds != null && retryAfterSeconds > SHORT_RETRY_AFTER_SECONDS;
      if (tooLongToWaitHere || attempt === maxAttempts) {
        throw new ProviderFetchError('Instagram API HTTP 429', {
          category: FETCH_ERROR.RATE_LIMITED,
          status: 429,
          retryAfterSeconds
        });
      }
      const delayMs = retryAfterSeconds != null
        ? Math.round(retryAfterSeconds * 1000)
        : retryDelayMs(attempt, getRandom);
      await pause(sleep, delayMs, signal);
      continue;
    }

    lastError = new Error(`Instagram API HTTP ${resp.status}`);

    if (!RETRYABLE_HTTP_STATUS.has(resp.status) || attempt === maxAttempts) {
      throw lastError;
    }

    await pause(sleep, retryDelayMs(attempt, getRandom), signal);
  }

  throw lastError;
}

export function buildPostDescription(node) {
  const media = node.edge_sidecar_to_children
    ? node.edge_sidecar_to_children.edges.map(e => {
        const n = e.node;
        return n.is_video
          ? `<video controls poster="${n.display_url}"><source src="${n.video_url || ''}" type="video/mp4"></video>`
          : `<img src="${n.display_url}" style="max-width:100%">`;
      }).join('<br>')
    : node.is_video
      ? `<video controls poster="${node.display_url}"><source src="${node.video_url || ''}" type="video/mp4"></video>`
      : `<img src="${node.display_url}" style="max-width:100%">`;

  const caption = node.edge_media_to_caption?.edges?.[0]?.node?.text || '';
  return caption ? `${media}<br><p>${escapeHtml(caption).replace(/\n/g, '<br>')}</p>` : media;
}

export function mapNodeToPost(username, node) {
  return {
    id: node.id,
    title: (node.edge_media_to_caption?.edges?.[0]?.node?.text || '').split('\n')[0].substring(0, 100) || `@${username} post`,
    description: buildPostDescription(node),
    link: `https://www.instagram.com/p/${node.shortcode}/`,
    image: node.display_url || node.thumbnail_src || '',
    date: node.taken_at_timestamp ? new Date(node.taken_at_timestamp * 1000).toISOString() : new Date().toISOString(),
    canonical_id: node.id,
    media_type: node.is_video ? 'video' : 'image'
  };
}

export async function fetchRawProfile(username, deps = {}) {
  const url = `${IG_BASE}/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
  const data = await fetchInstagramJson(url, { headers: IG_HEADERS }, deps);
  if (data?.require_login || data?.checkpoint_url) {
    throw new ProviderFetchError('Instagram verification challenge', {
      category: FETCH_ERROR.RESTRICTED,
      status: 403
    });
  }
  const user = data?.data?.user;
  if (!user) throw new Error('No user data in Instagram API response');

  const timeline = user.edge_owner_to_timeline_media;
  if (!timeline || !Array.isArray(timeline.edges)) {
    return {
      nodes: [],
      meta: { sourceCount: 0, emptyReason: 'anomalous' }
    };
  }

  const edges = timeline.edges;
  return {
    nodes: edges.map(({ node }) => node),
    meta: {
      sourceCount: edges.length,
      emptyReason: edges.length === 0 ? 'no_posts' : ''
    }
  };
}

export async function fetchProfile(username, deps = {}) {
  const { nodes, meta } = await fetchRawProfile(username, deps);
  return {
    posts: nodes.map(node => mapNodeToPost(username, node)),
    meta
  };
}

export async function validateProfile(username, deps = {}) {
  const { nodes } = await fetchRawProfile(username, deps);
  return { username, sourceCount: nodes.length };
}

// 诊断用：单次抓取，不重试，直接暴露原始 HTTP 状态，方便对比不同 Cloudflare colo 的表现。
// 注意：不要写入任何缓存或抓取状态，仅用于探测。
export async function probeProfile(username, deps = {}) {
  const fetch = deps?.fetch || globalThis.fetch;
  if (typeof fetch !== 'function') {
    throw new Error('fetch must be a function');
  }

  const url = `${IG_BASE}/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
  const resp = await fetch(url, { headers: IG_HEADERS });

  if (!resp.ok) {
    return { ok: false, status: resp.status, sourceCount: null, error: `Instagram API HTTP ${resp.status}` };
  }

  let data;
  try {
    data = await resp.json();
  } catch (e) {
    return { ok: false, status: resp.status, sourceCount: null, parseError: true, error: 'Failed to parse Instagram response' };
  }

  const user = data?.data?.user;
  if (!user) {
    return { ok: false, status: resp.status, sourceCount: 0, error: 'No user data in Instagram API response' };
  }

  const edges = user.edge_owner_to_timeline_media?.edges || [];
  return { ok: true, status: resp.status, sourceCount: edges.length };
}
