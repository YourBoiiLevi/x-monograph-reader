import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRssFeed, runBuild } from '../src/build.mjs';
import {
  createDefaultState,
  fetchAccountTimeline,
  normalizeTweet,
  selectNewTweetsAndUpdateState,
  updateReaderCache,
} from '../src/fetch.mjs';
import { replaceTweetCards } from '../src/render-card.mjs';
import { finalizeBackfill, maximumThinkingLevel, validateAndNormalizeBrief } from '../src/summarize.mjs';
import { writeJson } from '../src/utils.mjs';

test('normalizeTweet captures photos, gifs/videos, quotes, and reposts', () => {
  const raw = {
    id: '9001',
    url: 'https://x.com/teortaxesTex/status/9001',
    text: 'Check this benchmark chart.\nhttps://example.com/paper',
    created_at: 'Sat Nov 28 12:00:00 +0000 2026',
    created_timestamp: 1795867200,
    replies: 4,
    reposts: 12,
    likes: 150,
    bookmarks: 30,
    views: 9200,
    author: {
      screen_name: 'originalAuthor',
      name: 'Original Author',
      avatar_url: 'https://pbs.twimg.com/profile_images/1.jpg',
      verification: { verified: true },
    },
    reposted_by: {
      screen_name: 'teortaxesTex',
      name: 'Teortaxes',
    },
    media: {
      all: [
        { type: 'photo', id: 'm1', url: 'https://pbs.twimg.com/media/abc.jpg?name=orig', width: 800, height: 600 },
        {
          type: 'gif',
          id: 'm2',
          url: 'https://video.twimg.com/tweet_video/xyz.mp4',
          thumbnail_url: 'https://pbs.twimg.com/tweet_video_thumb/xyz.jpg',
        },
      ],
    },
    quote: {
      id: '8999',
      url: 'https://x.com/SemiAnalysis_/status/8999',
      text: 'Quoted cluster spec',
      created_timestamp: 1795860000,
      author: { screen_name: 'SemiAnalysis_', name: 'SemiAnalysis' },
    },
  };

  const t = normalizeTweet(raw, 'teortaxesTex', '2026-11-28T15:00:00.000Z');
  assert.equal(t.id, '9001');
  assert.equal(t.reposted_by.screen_name, 'teortaxesTex');
  assert.equal(t.media.length, 2);
  assert.equal(t.media[0].type, 'photo');
  assert.equal(t.media[1].type, 'gif');
  assert.equal(t.quote.id, '8999');
  assert.equal(t.metrics.likes, 150);
});

test('fetchAccountTimeline makes four exponential-backoff retries for transient FxTwitter errors', async () => {
  let calls = 0;
  const waits = [];
  const result = await fetchAccountTimeline('example', {
    fetchImpl: async () => {
      calls += 1;
      if (calls < 5) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => ({ results: [{ id: '1' }] }) };
    },
    delayFn: async (ms) => waits.push(ms),
  });
  assert.equal(calls, 5);
  assert.deepEqual(waits, [1500, 3000, 6000, 12000]);
  assert.deepEqual(result, [{ id: '1' }]);
});

test('uses each model family’s maximum supported thinking level', () => {
  assert.equal(maximumThinkingLevel('gemini-4-hydrogen'), 'XHIGH');
  assert.equal(maximumThinkingLevel('gemini-3.8-flash'), 'HIGH');
});

test('finalizeBackfill marks only generated posts as seen', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monograph-backfill-'));
  const pendingPath = path.join(tmp, 'pending.json');
  const statePath = path.join(tmp, 'state.json');
  const statusPath = path.join(tmp, 'run-status.json');
  writeJson(statePath, { last_brief_at: null, last_fetch_at: null, seen_ids: ['old'] });
  writeJson(pendingPath, {
    fetched_at: '2026-12-02T00:00:00.000Z',
    next_seen_ids: ['old', 'yesterday', 'today'],
    tweets: [{ id: 'yesterday' }, { id: 'today' }],
  });
  finalizeBackfill({ pendingBatchPath: pendingPath, statePath, runStatusPath: statusPath, processedTweetIds: ['yesterday'] });
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  assert.deepEqual(state.seen_ids, ['old', 'yesterday']);
  assert.deepEqual(pending.deferred_tweet_ids, ['today']);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('selectNewTweetsAndUpdateState enforces 24h cold-start and catches old-timestamp retweets on subsequent runs', () => {
  const nowMs = Date.UTC(2026, 10, 28, 15, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);

  const recentTweet = normalizeTweet(
    { id: '101', text: 'Fresh inference kernel writeup with measurements', created_timestamp: nowSec - 3600 },
    'kalomaze',
    new Date(nowMs).toISOString()
  );
  const oldTweetOnColdStart = normalizeTweet(
    { id: '100', text: 'Tweet from three days ago before tracking began', created_timestamp: nowSec - 3 * 86400 },
    'kalomaze',
    new Date(nowMs).toISOString()
  );

  // Cold start: only last 24h selected, but both IDs added to seen_ids
  const cold = selectNewTweetsAndUpdateState([recentTweet, oldTweetOnColdStart], createDefaultState(), nowMs);
  assert.equal(cold.isColdStart, true);
  assert.deepEqual(cold.newTweets.map((t) => t.id), ['101']);
  assert.ok(cold.nextSeenIds.includes('100'));
  assert.ok(cold.nextSeenIds.includes('101'));

  // Subsequent run: old-timestamp tweet freshly retweeted MUST be captured, ancient non-RT skipped
  const state2 = {
    last_brief_at: new Date(nowMs).toISOString(),
    last_fetch_at: new Date(nowMs).toISOString(),
    seen_ids: cold.nextSeenIds,
  };
  const laterMs = nowMs + 6 * 3600 * 1000;
  const freshRtOfOldTweet = normalizeTweet(
    {
      id: '202',
      text: 'Retweeted seminal paper from 30 days ago',
      created_timestamp: nowSec - 30 * 86400,
      reposted_by: { screen_name: 'kalomaze', name: 'Kalomaze' },
    },
    'kalomaze',
    new Date(laterMs).toISOString()
  );
  const ancientPinnedTweet = normalizeTweet(
    {
      id: '203',
      text: 'Pinned tweet from 2024 that should not trigger brief',
      created_timestamp: nowSec - 400 * 86400,
      reposted_by: null,
    },
    'kalomaze',
    new Date(laterMs).toISOString()
  );

  const nextRun = selectNewTweetsAndUpdateState([recentTweet, freshRtOfOldTweet, ancientPinnedTweet], state2, laterMs);
  assert.equal(nextRun.isColdStart, false);
  assert.deepEqual(nextRun.newTweets.map((t) => t.id), ['202']);
});

test('validateAndNormalizeBrief strips hallucinated tweet IDs and script tags', () => {
  const t1 = normalizeTweet(
    { id: '555', text: 'Valid tweet about Blackwell NVL72', created_timestamp: 1795867200 },
    'SemiAnalysis_',
    '2026-11-28T15:00:00.000Z'
  );
  const tweetsById = new Map([['555', t1]]);

  const raw = {
    title: 'Silicon & Inference Signals',
    subtitle: 'NVL72 rack ramp updates.',
    tldr: ['Point A', 'Point B'],
    tags: ['Silicon'],
    bodyHtml:
      '<section><h2>01 / Silicon</h2><p>Details here.</p><script>alert(1)</script><tweet-card id="555"></tweet-card><tweet-card id="999999" /></section>',
  };

  const result = validateAndNormalizeBrief(raw, tweetsById);
  assert.deepEqual(result.citedIds, ['555']);
  assert.deepEqual(result.invalidIds, ['999999']);
  assert.ok(!result.bodyHtml.includes('<script>'));
  assert.ok(!result.bodyHtml.includes('999999'));
  assert.ok(result.bodyHtml.includes('<tweet-card id="555"></tweet-card>'));
});

test('replaceTweetCards renders Web cards with no-referrer and RSS blockquotes', () => {
  const t1 = normalizeTweet(
    {
      id: '777',
      url: 'https://x.com/tphuang/status/777',
      text: 'Packaging capacity update',
      created_timestamp: 1795867200,
      author: { screen_name: 'tphuang', name: 'TP Huang' },
      media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/test.jpg' }] },
    },
    'tphuang',
    '2026-11-28T15:00:00.000Z'
  );

  const html = '<section><p>Intro</p><tweet-card id="777"></tweet-card></section>';
  const web = replaceTweetCards(html, { 777: t1 }, 'web');
  assert.ok(web.includes('class="tweet-card"'));
  assert.ok(web.includes('referrerpolicy="no-referrer"'));
  assert.ok(!web.includes('<tweet-card'));

  const rss = replaceTweetCards(html, { 777: t1 }, 'rss');
  assert.ok(rss.includes('<blockquote>'));
  assert.ok(rss.includes('<img src="https://pbs.twimg.com/media/test.jpg"'));
  assert.ok(!rss.includes('<tweet-card'));
});

test('runBuild generates static pages, reader JSON, and valid RSS 2.0 feed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monograph-test-'));
  const briefsDir = path.join(tmp, 'briefs');
  const cachePath = path.join(tmp, 'reader-cache.json');
  const distDir = path.join(tmp, 'dist');

  const tweet = normalizeTweet(
    {
      id: '333',
      url: 'https://x.com/ns123abc/status/333',
      text: 'Test post for SSG & Reader',
      created_timestamp: 1795867200,
      author: { screen_name: 'ns123abc', name: 'NS' },
    },
    'ns123abc',
    '2026-11-28T15:00:00.000Z'
  );

  const cache = updateReaderCache(null, [tweet], Date.UTC(2026, 10, 28, 15, 0, 0));
  writeJson(cachePath, cache);

  writeJson(path.join(briefsDir, '2026-11-28.json'), {
    slug: '2026-11-28',
    date: '2026-11-28',
    generated_at: '2026-11-28T15:00:00.000Z',
    model: 'gemini-4-hydrogen',
    title: 'Test Brief Title',
    subtitle: 'Test brief subtitle',
    tldr: ['Takeaway one'],
    tags: ['AI'],
    bodyHtml: '<section><h2>01 / Test</h2><p>Body text</p><tweet-card id="333"></tweet-card></section>',
    citedIds: ['333'],
    tweets: { 333: tweet },
    stats: { source_tweets: 1 },
  });

  runBuild({
    briefsDir,
    readerCachePath: cachePath,
    distDir,
    basePath: '/reader/',
    siteUrl: 'https://user.github.io/reader',
  });

  const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const readerHtml = fs.readFileSync(path.join(distDir, 'reader', 'index.html'), 'utf8');
  const rssXml = fs.readFileSync(path.join(distDir, 'feed.xml'), 'utf8');

  assert.ok(indexHtml.includes('Test Brief Title'));
  assert.ok(indexHtml.includes('/reader/assets/style.css'));
  assert.ok(indexHtml.includes('class="tweet-card"'));
  assert.ok(readerHtml.includes('/reader/data/tweets.json'));
  assert.ok(rssXml.includes('<rss version="2.0"'));
  assert.ok(rssXml.includes('<blockquote>'));
  assert.ok(rssXml.includes('https://user.github.io/reader/briefs/2026-11-28/'));

  const rssStandalone = buildRssFeed([], {}, { siteUrl: '', basePath: '/' });
  assert.ok(rssStandalone.includes('<channel>'));

  fs.rmSync(tmp, { recursive: true, force: true });
});
