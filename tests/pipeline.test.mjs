import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRssFeed, runBuild } from '../src/build.mjs';
import {
  createDefaultState,
  fetchAccountTimeline,
  fetchVxTwitterTimeline,
  normalizeTweet,
  runFetch,
  selectNewTweetsAndUpdateState,
  updateReaderCache,
} from '../src/fetch.mjs';
import { replaceTweetCards } from '../src/render-card.mjs';
import { finalizeBackfill, maximumThinkingLevel, runBrief, shouldGenerateDailyBrief, validateAndNormalizeBrief } from '../src/summarize.mjs';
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

test('fetchAccountTimeline skips retries on non-retryable 4xx, respects Retry-After, and retries error payload codes', async () => {
  let forbiddenCalls = 0;
  await assert.rejects(
    () =>
      fetchAccountTimeline('forbidden', {
        fetchImpl: async () => {
          forbiddenCalls += 1;
          return { ok: false, status: 403 };
        },
        delayFn: async () => {},
      }),
    /HTTP 403/
  );
  assert.equal(forbiddenCalls, 1);

  let rateCalls = 0;
  const waits = [];
  const result = await fetchAccountTimeline('ratelimited', {
    retries: 2,
    fetchImpl: async () => {
      rateCalls += 1;
      if (rateCalls === 1) {
        return { ok: false, status: 429, headers: new Headers({ 'Retry-After': '5' }) };
      }
      if (rateCalls === 2) {
        return { ok: true, status: 200, json: async () => ({ code: 500, results: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 200, results: [{ id: '42' }] }) };
    },
    delayFn: async (ms) => waits.push(ms),
  });
  assert.equal(rateCalls, 3);
  assert.deepEqual(waits, [5000, 3000]);
  assert.deepEqual(result, [{ id: '42' }]);
});

test('normalizeTweet normalizes VxTwitter payloads including media, replies, retweets, and quotes', () => {
  const vxRaw = {
    tweetID: '9500',
    tweetURL: 'https://twitter.com/teortaxesTex/status/9500',
    text: 'RT @zephyr_z9: Original insight about inference',
    date: 'Sat Dec 12 02:15:12 +0000 2026',
    date_epoch: 1797041712,
    likes: 12,
    retweets: 3,
    replies: 1,
    user_screen_name: 'teortaxesTex',
    user_name: 'Teortaxes',
    user_profile_image_url: 'https://pbs.twimg.com/profile_images/t.jpg',
    retweetURL: 'https://twitter.com/i/status/9490',
    replyingTo: 'SemiAnalysis_',
    replyingToID: '9400',
    media_extended: [
      {
        id_str: 'm10',
        type: 'video',
        url: 'https://video.twimg.com/v.mp4',
        thumbnail_url: 'https://pbs.twimg.com/v.jpg',
        size: { width: 1280, height: 720 },
        duration_millis: 4500,
      },
    ],
    qrt: {
      tweetID: '9480',
      tweetURL: 'https://twitter.com/kalomaze/status/9480',
      text: 'Quoted post',
      date_epoch: 1797040000,
      user_screen_name: 'kalomaze',
      user_name: 'Kalomaze',
    },
  };

  const t = normalizeTweet(vxRaw, 'teortaxesTex', '2026-12-12T08:00:00.000Z');
  assert.equal(t.id, '9490');
  assert.equal(t.url, 'https://x.com/zephyr_z9/status/9490');
  assert.equal(t.text, 'Original insight about inference');
  assert.equal(t.author.screen_name, 'zephyr_z9');
  assert.equal(t.reposted_by.screen_name, 'teortaxesTex');
  assert.equal(t.replying_to.screen_name, 'SemiAnalysis_');
  assert.equal(t.media[0].type, 'video');
  assert.equal(t.media[0].duration, 4.5);
  assert.equal(t.quote.id, '9480');
  assert.equal(t.metrics.reposts, 3);
});

test('fetchVxTwitterTimeline does not retry 404 User not found and enriches unseen retweets', async () => {
  let missingCalls = 0;
  await assert.rejects(
    () =>
      fetchVxTwitterTimeline('missing', {
        retries: 2,
        fetchImpl: async () => {
          missingCalls += 1;
          return { ok: false, status: 404 };
        },
        delayFn: async () => {},
      }),
    /HTTP 404/
  );
  assert.equal(missingCalls, 1);

  const items = await fetchVxTwitterTimeline('teortaxesTex', {
    retries: 0,
    enrichTweets: true,
    seenIds: [],
    fetchImpl: async (url) => {
      if (url.includes('/i/status/999')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tweetID: '999',
            tweetURL: 'https://twitter.com/zephyr_z9/status/999',
            text: 'Full untruncated original text beyond 140 chars',
            date_epoch: 1797041700,
            user_screen_name: 'zephyr_z9',
            user_name: 'Zephyr',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          latest_tweets: [
            {
              tweetID: '1000',
              text: 'RT @zephyr_z9: Full untruncated...',
              date_epoch: 1797041712,
              user_screen_name: 'teortaxesTex',
              user_name: 'Teortaxes',
              retweetURL: 'https://twitter.com/i/status/999',
            },
          ],
        }),
      };
    },
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].tweetID, '999');
  assert.equal(items[0].reposted_by.screen_name, 'teortaxesTex');
});

test('runFetch retries transient FxTwitter failures after cooldown and switches to VxTwitter backup at threshold', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monograph-fetch-'));
  const accountsPath = path.join(tmp, 'accounts.json');
  const statePath = path.join(tmp, 'state.json');
  const readerCachePath = path.join(tmp, 'reader-cache.json');
  const pendingBatchPath = path.join(tmp, 'pending-batch.json');
  const dailyProgressPath = path.join(tmp, 'daily-progress.json');
  const runStatusPath = path.join(tmp, 'run-status.json');
  const nowSec = Math.floor(Date.now() / 1000) - 600;

  writeJson(accountsPath, { accounts: ['acct1', 'acct2', 'acct3', 'acct4'] });
  writeJson(statePath, { last_brief_at: '2026-12-11T00:00:00.000Z', last_fetch_at: null, seen_ids: [] });

  // Case 1: Single FxTwitter failure recovers on Pass 2 after cooldown without tripping VxTwitter backup.
  const fxCalls1 = new Map();
  let cooldownWaits = 0;
  const res1 = await runFetch({
    accountsPath,
    statePath,
    readerCachePath,
    pendingBatchPath,
    dailyProgressPath,
    useDailyProgress: false,
    runStatusPath,
    delayMs: 0,
    cooldownMs: 1234,
    pass1Retries: 1,
    pass2Retries: 1,
    backupThreshold: 2,
    jitter: 0,
    enrichVxTweets: false,
    delayFn: async (ms) => {
      if (ms === 1234) cooldownWaits += 1;
    },
    fetchImpl: async (url) => {
      const user = url.match(/\/profile\/([^/]+)\//)?.[1];
      fxCalls1.set(user, (fxCalls1.get(user) || 0) + 1);
      if (user === 'acct2' && fxCalls1.get(user) <= 2) {
        return { ok: false, status: 404 };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{ id: `${user}-1`, text: `Fresh update from ${user} with benchmark details`, created_timestamp: nowSec }],
        }),
      };
    },
  });
  assert.equal(cooldownWaits, 1);
  assert.equal(res1.pendingBatch.accounts_ok, 4);
  assert.equal(res1.pendingBatch.vx_backup_triggered, false);
  assert.equal(res1.pendingBatch.providers.fxtwitter, 4);

  // Case 2: When 2 FxTwitter fetches fail (threshold=2), switch remaining and failed accounts to VxTwitter backup.
  const calledUrls = [];
  const res2 = await runFetch({
    accountsPath,
    statePath,
    readerCachePath,
    pendingBatchPath,
    dailyProgressPath,
    useDailyProgress: false,
    runStatusPath,
    delayMs: 0,
    cooldownMs: 0,
    pass1Retries: 1,
    pass2Retries: 1,
    vxRetries: 0,
    backupThreshold: 2,
    jitter: 0,
    enrichVxTweets: false,
    delayFn: async () => {},
    fetchImpl: async (url) => {
      calledUrls.push(url);
      if (url.includes('api.fxtwitter.com')) {
        if (url.includes('/acct1/') || url.includes('/acct2/')) {
          return { ok: false, status: 500 };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [{ id: 'fx-ok', text: 'FxTwitter post with full details', created_timestamp: nowSec }],
          }),
        };
      }
      const user = url.match(/api\.vxtwitter\.com\/([^?]+)/)?.[1];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          latest_tweets: [
            {
              tweetID: `vx-${user}`,
              text: `VxTwitter backup post for ${user} with metrics`,
              date_epoch: nowSec,
              user_screen_name: user,
              user_name: user,
            },
          ],
        }),
      };
    },
  });

  assert.equal(res2.pendingBatch.accounts_ok, 4);
  assert.equal(res2.pendingBatch.vx_backup_triggered, true);
  // acct1 and acct2 fail FxTwitter -> trips threshold=2 -> acct3, acct4, acct1, acct2 fetched via VxTwitter;
  // FxTwitter should never even be called for acct3 or acct4!
  assert.ok(!calledUrls.some((u) => u.includes('api.fxtwitter.com/2/profile/acct3/')));
  assert.ok(!calledUrls.some((u) => u.includes('api.fxtwitter.com/2/profile/acct4/')));
  assert.equal(res2.pendingBatch.providers.vxtwitter, 4);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('runFetch resumes missing accounts on same UTC day and strictly improves coverage', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monograph-progress-'));
  const accountsPath = path.join(tmp, 'accounts.json');
  const statePath = path.join(tmp, 'state.json');
  const readerCachePath = path.join(tmp, 'reader-cache.json');
  const pendingBatchPath = path.join(tmp, 'pending-batch.json');
  const dailyProgressPath = path.join(tmp, 'daily-progress.json');
  const runStatusPath = path.join(tmp, 'run-status.json');
  const nowMs = Date.UTC(2026, 11, 26, 10, 0, 0);
  const nowSec = Math.floor(nowMs / 1000) - 600;

  writeJson(accountsPath, { accounts: ['acct1', 'acct2', 'acct3', 'acct4'] });
  writeJson(statePath, { last_brief_at: '2026-12-25T00:00:00.000Z', last_fetch_at: null, seen_ids: [] });

  // Run 1: acct1 and acct2 succeed, acct3 and acct4 fail on both providers.
  const run1 = await runFetch({
    accountsPath,
    statePath,
    readerCachePath,
    pendingBatchPath,
    dailyProgressPath,
    runStatusPath,
    delayMs: 0,
    cooldownMs: 0,
    pass1Retries: 0,
    pass2Retries: 0,
    vxRetries: 0,
    backupThreshold: 2,
    jitter: 0,
    enrichVxTweets: false,
    nowMs,
    delayFn: async () => {},
    fetchImpl: async (url) => {
      if (url.includes('acct1') || url.includes('acct2')) {
        const user = url.includes('acct1') ? 'acct1' : 'acct2';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [{ id: `${user}-post`, text: `Signal update from ${user} with details`, created_timestamp: nowSec }],
          }),
        };
      }
      return { ok: false, status: 500 };
    },
  });
  assert.equal(run1.pendingBatch.accounts_ok, 2);
  assert.deepEqual(run1.pendingBatch.accounts_ok_list, ['acct1', 'acct2']);

  // Run 2 (same UTC day): must only request acct3 and acct4, never re-fetch acct1 or acct2.
  const calledInRun2 = [];
  const run2 = await runFetch({
    accountsPath,
    statePath,
    readerCachePath,
    pendingBatchPath,
    dailyProgressPath,
    runStatusPath,
    delayMs: 0,
    cooldownMs: 0,
    pass1Retries: 0,
    pass2Retries: 0,
    vxRetries: 0,
    backupThreshold: 2,
    jitter: 0,
    enrichVxTweets: false,
    nowMs: nowMs + 30 * 60 * 1000,
    delayFn: async () => {},
    fetchImpl: async (url) => {
      calledInRun2.push(url);
      const user = url.includes('acct3') ? 'acct3' : 'acct4';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{ id: `${user}-post`, text: `Follow-up signal from ${user} with details`, created_timestamp: nowSec }],
        }),
      };
    },
  });
  assert.ok(!calledInRun2.some((u) => u.includes('acct1') || u.includes('acct2')));
  assert.equal(run2.pendingBatch.accounts_ok, 4);
  assert.equal(run2.pendingBatch.accounts_carried, 2);
  assert.equal(run2.pendingBatch.accounts_fetched_this_run, 2);
  assert.equal(run2.pendingBatch.tweets.length, 4);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('shouldGenerateDailyBrief enforces sane floor, upgrade delta, and daily cap', () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  const opts = { now, minAccounts: 14, maxPerDay: 2, upgradeMinAccounts: 2 };

  // Below floor -> error
  assert.equal(shouldGenerateDailyBrief({ date: '2026-12-26', accounts_total: 19, accounts_ok: 13 }, opts).action, 'error');
  // First brief at floor -> generate
  assert.equal(shouldGenerateDailyBrief({ date: '2026-12-26', accounts_total: 19, accounts_ok: 14, briefs_generated_today: 0 }, opts).action, 'generate');
  // Only +1 account and not complete -> skip to avoid spamming duplicates
  assert.equal(
    shouldGenerateDailyBrief(
      { date: '2026-12-26', accounts_total: 19, accounts_ok: 16, briefs_generated_today: 1, last_brief_accounts_ok: 15 },
      opts
    ).action,
    'skip'
  );
  // Gained +2 accounts -> generate upgrade brief
  assert.equal(
    shouldGenerateDailyBrief(
      { date: '2026-12-26', accounts_total: 19, accounts_ok: 17, briefs_generated_today: 1, last_brief_accounts_ok: 15 },
      opts
    ).action,
    'generate'
  );
  // Reached complete 19/19 even if only +1 -> generate upgrade brief
  assert.equal(
    shouldGenerateDailyBrief(
      { date: '2026-12-26', accounts_total: 19, accounts_ok: 19, briefs_generated_today: 1, last_brief_accounts_ok: 18 },
      opts
    ).action,
    'generate'
  );
  // Already complete -> skip
  assert.equal(
    shouldGenerateDailyBrief(
      { date: '2026-12-26', accounts_total: 19, accounts_ok: 19, briefs_generated_today: 1, last_brief_accounts_ok: 19 },
      opts
    ).action,
    'skip'
  );
  // Hit maxPerDay -> skip
  assert.equal(
    shouldGenerateDailyBrief(
      { date: '2026-12-26', accounts_total: 19, accounts_ok: 19, briefs_generated_today: 2, last_brief_accounts_ok: 15 },
      opts
    ).action,
    'skip'
  );
});

test('runBrief tracks same-day brief upgrades in daily-progress.json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monograph-upgrade-'));
  const pendingPath = path.join(tmp, 'pending.json');
  const progressPath = path.join(tmp, 'daily-progress.json');
  const statePath = path.join(tmp, 'state.json');
  const statusPath = path.join(tmp, 'run-status.json');
  const briefsDir = path.join(tmp, 'briefs');
  const now = new Date('2026-12-26T12:00:00.000Z');
  const tweet = normalizeTweet(
    { id: '111', text: 'Major kernel announcement with benchmarks', created_timestamp: Math.floor(now.getTime() / 1000) - 600 },
    'acct1',
    now.toISOString()
  );

  writeJson(statePath, { last_brief_at: null, last_fetch_at: null, seen_ids: [] });
  writeJson(progressPath, {
    date: '2026-12-26',
    accounts_total: 19,
    accounts_ok: Array.from({ length: 15 }, (_, i) => `a${i}`),
    tweets: [tweet],
    seen_ids: ['111'],
    briefs_generated: 0,
    last_brief_accounts_ok: 0,
  });
  writeJson(pendingPath, {
    date: '2026-12-26',
    fetched_at: now.toISOString(),
    accounts_total: 19,
    accounts_ok: 15,
    briefs_generated_today: 0,
    last_brief_accounts_ok: 0,
    next_seen_ids: ['111'],
    tweets: [tweet],
  });

  const fakeGen = async () => ({
    title: 'Initial Brief',
    subtitle: 'Sub',
    tldr: ['One'],
    tags: ['AI'],
    bodyHtml: '<section><h2>01 / Test</h2><tweet-card id="111"></tweet-card></section>',
    citedIds: ['111'],
    invalidIds: [],
    model: 'mock-model',
    sourcePostsSupplied: 1,
  });

  const first = await runBrief({
    pendingBatchPath: pendingPath,
    dailyProgressPath: progressPath,
    statePath,
    runStatusPath: statusPath,
    briefsDir,
    now,
    generateFn: fakeGen,
  });
  assert.equal(first.slug, '2026-12-26');
  const prog1 = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
  assert.equal(prog1.briefs_generated, 1);
  assert.equal(prog1.last_brief_accounts_ok, 15);

  // Re-running with same 15/19 skips.
  const dup = await runBrief({
    pendingBatchPath: pendingPath,
    dailyProgressPath: progressPath,
    statePath,
    runStatusPath: statusPath,
    briefsDir,
    now,
    generateFn: fakeGen,
  });
  assert.equal(dup, null);

  // Upgrading to 19/19 generates 2026-12-26-2.
  writeJson(pendingPath, {
    ...JSON.parse(fs.readFileSync(pendingPath, 'utf8')),
    accounts_ok: 19,
  });
  const second = await runBrief({
    pendingBatchPath: pendingPath,
    dailyProgressPath: progressPath,
    statePath,
    runStatusPath: statusPath,
    briefsDir,
    now,
    generateFn: fakeGen,
  });
  assert.equal(second.slug, '2026-12-26-2');
  assert.equal(second.stats.is_upgrade, true);
  const prog2 = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
  assert.equal(prog2.briefs_generated, 2);
  assert.equal(prog2.last_brief_accounts_ok, 19);

  fs.rmSync(tmp, { recursive: true, force: true });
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
