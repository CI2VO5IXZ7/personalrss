import { Hono } from 'hono';
import { redactText } from '../../security/url.js';
import { logError } from '../../log.js';

export const FEED_CACHE_CONTROL = 'public, max-age=30';

export function weakFeedEtag(body) {
  let hash = 2166136261;
  const text = String(body);
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `W/"${(hash >>> 0).toString(16)}-${text.length}"`;
}

export function createGeneratorRouter(service) {
  const router = new Hono();

  router.get('/feeds/:id', async (c) => {
    const param = c.req.param('id');
    if (!param.endsWith('.xml')) {
      return c.text('Not Found', 404);
    }

    const idParam = param.slice(0, -4);
    if (!/^[1-9]\d*$/.test(idParam)) {
      return c.text('Not Found', 404);
    }

    const id = parseInt(idParam, 10);
    const db = c.env?.DB;
    if (!db) {
      return c.text('Internal Server Error', 500);
    }

    const feedUrl = c.req.url;

    try {
      const feedXml = await service.getFeed(db, id, feedUrl);
      if (feedXml === null) {
        return c.text('Not Found', 404);
      }

      const etag = weakFeedEtag(feedXml);
      c.header('Content-Type', 'application/rss+xml; charset=utf-8');
      c.header('Cache-Control', FEED_CACHE_CONTROL);
      c.header('ETag', etag);
      if (c.req.header('If-None-Match') === etag) {
        return c.body(null, 304);
      }
      return c.body(feedXml);
    } catch (err) {
      const cleanError = redactText(err.message || String(err));
      logError('generator.route_failed', {
        id,
        error: cleanError
      });
      return c.text('Internal Server Error', 500);
    }
  });

  return router;
}
