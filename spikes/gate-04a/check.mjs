import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/timeline.json', import.meta.url), 'utf8'));

function stripHtml(text) {
  return String(text || '').replace(/<[^>]*>/g, '');
}

function normalize(post, seenIds) {
  const id = String(post.id || '');
  if (!id) return { drop: true, reason: 'missing_id' };
  if (post.is_pinned && seenIds.has(id)) return { drop: true, reason: 'pinned_already_seen' };
  seenIds.add(id);
  return {
    drop: false,
    itemKey: id,
    text: stripHtml(post.text),
    publishedAt: post.created_at || null,
    publishedAtState: post.created_at ? 'known' : 'unknown',
    kind: post.retweeted_status ? 'repost' : (post.media_type || 'status')
  };
}

function classifyHttp(status) {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'restricted';
  if (status === 302) return 'visitor_challenge';
  return 'other';
}

test('synthetic cases keep native ids and do not treat same text as one post', () => {
  const seen = new Set();
  const kept = [];
  for (const sample of fixture.cases) {
    for (const post of sample.posts) {
      const item = normalize(post, seen);
      if (!item.drop) kept.push(item);
    }
  }
  const ids = kept.map(item => item.itemKey);
  assert.deepEqual(ids.filter(id => id === '6001' || id === '6002'), ['6001', '6002']);
  assert.equal(kept.find(item => item.itemKey === '5001').text.includes('<script>'), false);
  assert.equal(kept.find(item => item.itemKey === '7001').publishedAtState, 'unknown');
  assert.equal(kept.find(item => item.itemKey === '2001').kind, 'repost');
});

test('a pinned post already seen is not a new item', () => {
  const seen = new Set(['1001']);
  const pinned = fixture.cases.find(sample => sample.name === 'pinned').posts[0];
  assert.equal(normalize(pinned, seen).reason, 'pinned_already_seen');
});

test('http failures stay in their own classes', () => {
  assert.deepEqual(fixture.failures.map(item => classifyHttp(item.status)), [
    'restricted',
    'rate_limited',
    'visitor_challenge'
  ]);
});
