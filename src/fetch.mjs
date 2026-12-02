import dns from 'node:dns';
import path from 'node:path';
import { ROOT_DIR, readJson, sleep, writeJson } from './utils.mjs';

// Prefer IPv4 first to avoid dual-stack TLS resets observed against FxEmbed endpoints.
dns.setDefaultResultOrder('ipv4first');

const DEFAULT_USER_AGENT =
  process.env.FETCH_USER_AGENT || 'MonographBriefReader/1.0 (+https://github.com/actions)';
const REQUEST_DELAY_MS = Number(process.env.FETCH_DELAY_MS ?? 850);
const FXTWITTER_RETRIES = Number(process.env.FXTWITTER_RETRIES ?? 4);
const MAX_SEEN_IDS = 8000;
const READER_RETENTION_DAYS = 7;

export const PATHS = {
  accounts: path.join(ROOT_DIR, 'accounts.json'),
  state: path.join(ROOT_DIR, 'state.json'),
  readerCache: path.join(ROOT_DIR, 'data', 'reader-cache.json'),
  pendingBatch: path.join(ROOT_DIR, 'data', 'pending-batch.json'),
  runStatus: path.join(ROOT_DIR, 'data', 'run-status.json'),
  briefsDir: path.join(ROOT_DIR, 'data', 'briefs'),
  distDir: path.join(ROOT_DIR, 'dist'),
};

export function recordRunEvent(event, runStatusPath = PATHS.runStatus) {
  const previous = readJson(runStatusPath, { history: [] });
  const entry = {
    at: new Date().toISOString(),
    ...event,
  };
  const history = [entry, ...(Array.isArray(previous.history) ? previous.history : [])].slice(0, 30);
  const next = { updated_at: entry.at, latest: entry, history };
  writeJson(runStatusPath, next);
  return next;
}

export function createDefaultState() {
  return {
    last_brief_at: null,
    last_fetch_at: null,
    seen_ids: [],
  };
}

function normalizeMediaList(mediaObj) {
  const items = Array.isArray(mediaObj?.all) ? mediaObj.all : [];
  return items
    .map((m) => {
      if (!m || !m.url) return null;
      return {
        id: m.id ? String(m.id) : null,
        type: m.type === 'video' || m.type === 'gif' ? m.type : 'photo',
        url: m.url,
        thumbnail_url: m.thumbnail_url || null,
        width: m.width || null,
        height: m.height || null,
        duration: m.duration || 0,
      };
    })
    .filter(Boolean);
}

export function normalizeTweet(raw, trackedAccount, fetchedAtIso, depth = 0) {
  if (!raw || !raw.id) return null;
  const author = raw.author || {};
  const repostedBy = raw.reposted_by
    ? {
        screen_name: raw.reposted_by.screen_name || trackedAccount,
        name: raw.reposted_by.name || raw.reposted_by.screen_name || trackedAccount,
        avatar_url: raw.reposted_by.avatar_url || null,
        url: raw.reposted_by.url || `https://x.com/${raw.reposted_by.screen_name || trackedAccount}`,
      }
    : null;

  const replyingTo = raw.replying_to
    ? {
        screen_name: raw.replying_to.screen_name || '',
        status: raw.replying_to.status ? String(raw.replying_to.status) : null,
        url: raw.replying_to.url || null,
      }
    : null;

  const quote =
    depth === 0 && raw.quote && raw.quote.id
      ? normalizeTweet(raw.quote, trackedAccount, fetchedAtIso, 1)
      : null;

  const createdTs = Number(raw.created_timestamp) || Math.floor(Date.parse(raw.created_at || fetchedAtIso) / 1000);

  return {
    id: String(raw.id),
    url: raw.url || `https://x.com/${author.screen_name || trackedAccount}/status/${raw.id}`,
    tracked_account: trackedAccount,
    tracked_accounts: [trackedAccount],
    text: raw.text || '',
    created_at: raw.created_at || new Date(createdTs * 1000).toUTCString(),
    created_timestamp: createdTs,
    activity_timestamp: createdTs,
    fetched_at: fetchedAtIso,
    lang: raw.lang || null,
    is_note_tweet: Boolean(raw.is_note_tweet),
    author: {
      screen_name: author.screen_name || trackedAccount,
      name: author.name || author.screen_name || trackedAccount,
      avatar_url: author.avatar_url || null,
      url: author.url || `https://x.com/${author.screen_name || trackedAccount}`,
      verified: Boolean(author.verification?.verified),
    },
    reposted_by: repostedBy,
    replying_to: replyingTo,
    media: normalizeMediaList(raw.media),
    quote,
    metrics: {
      replies: Number(raw.replies) || 0,
      reposts: Number(raw.reposts) || 0,
      likes: Number(raw.likes) || 0,
      bookmarks: Number(raw.bookmarks) || 0,
      views: Number(raw.views) || 0,
    },
  };
}

export async function fetchAccountTimeline(
  username,
  { fetchImpl = fetch, retries = FXTWITTER_RETRIES, delayFn = sleep } = {}
) {
  const url = `https://api.fxtwitter.com/2/profile/${encodeURIComponent(username)}/statuses`;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15000),
      });

      // FxEmbed occasionally returns transient 404/429/5xx under bursty traffic.
      if ([404, 429, 500, 502, 503, 504].includes(res.status) && attempt < retries) {
        const waitMs = Math.min(30_000, 1_500 * 2 ** attempt);
        console.warn(`[fetch] @${username}: HTTP ${res.status}; retry ${attempt + 1}/${retries} in ${waitMs / 1000}s`);
        await delayFn(waitMs);
        continue;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for @${username}`);
      }

      const payload = await res.json();
      if (!payload || !Array.isArray(payload.results)) {
        throw new Error(`Unexpected response shape for @${username}`);
      }

      return payload.results;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        const waitMs = Math.min(30_000, 1_500 * 2 ** attempt);
        console.warn(`[fetch] @${username}: ${err.message}; retry ${attempt + 1}/${retries} in ${waitMs / 1000}s`);
        await delayFn(waitMs);
      }
    }
  }

  throw lastError || new Error(`Failed to fetch @${username}`);
}

export function isMeaningfulTweet(tweet) {
  if (!tweet) return false;
  const text = (tweet.text || '').replace(/https?:\/\/\S+/g, '').trim();
  const hasRichPayload = Boolean(tweet.quote) || (tweet.media && tweet.media.length > 0);
  const hasUrl = /https?:\/\/\S+/.test(tweet.text || '');
  return text.length >= 12 || hasRichPayload || hasUrl;
}

export function selectNewTweetsAndUpdateState(allNormalizedTweets, state, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const isColdStart = !state.last_brief_at;
  const coldStartCutoff = nowSec - 24 * 3600;
  // Guard against newly discovered ancient pinned non-retweets on subsequent runs.
  const nonRepostFloor = nowSec - 14 * 24 * 3600;

  const existingSeen = new Set(Array.isArray(state.seen_ids) ? state.seen_ids.map(String) : []);
  const batchSeen = new Set();
  const newTweets = [];

  for (const tweet of allNormalizedTweets) {
    if (!tweet || !tweet.id) continue;
    const id = String(tweet.id);
    if (batchSeen.has(id)) continue;
    batchSeen.add(id);

    if (existingSeen.has(id)) continue;

    if (isColdStart) {
      if (tweet.created_timestamp >= coldStartCutoff) {
        newTweets.push(tweet);
      }
    } else {
      const isRepost = Boolean(tweet.reposted_by);
      if (isRepost || tweet.created_timestamp >= nonRepostFloor) {
        newTweets.push(tweet);
      }
    }
  }

  // Keep existing IDs minus current batch, then append current batch at the tail
  // so every active timeline ID stays protected from pruning.
  const retained = (state.seen_ids || []).map(String).filter((id) => !batchSeen.has(id));
  const merged = [...retained, ...batchSeen];
  const prunedSeenIds = merged.length > MAX_SEEN_IDS ? merged.slice(merged.length - MAX_SEEN_IDS) : merged;

  const meaningfulTweets = newTweets.filter(isMeaningfulTweet);

  // Sort chronologically newest-first for clean prompt ordering.
  meaningfulTweets.sort((a, b) => b.created_timestamp - a.created_timestamp);

  return {
    isColdStart,
    newTweets: meaningfulTweets,
    allNewCount: newTweets.length,
    nextSeenIds: prunedSeenIds,
  };
}

export function updateReaderCache(existingCache, allNormalizedTweets, nowMs = Date.now(), retentionDays = READER_RETENTION_DAYS) {
  const nowSec = Math.floor(nowMs / 1000);
  const cutoffSec = nowSec - retentionDays * 24 * 3600;

  const byId = new Map();
  for (const prev of existingCache?.tweets || []) {
    if (prev && prev.id) byId.set(String(prev.id), prev);
  }

  for (const tweet of allNormalizedTweets) {
    if (!tweet || !tweet.id) continue;
    const id = String(tweet.id);
    const existing = byId.get(id);
    if (existing) {
      const mergedAccounts = Array.from(
        new Set([...(existing.tracked_accounts || [existing.tracked_account]), tweet.tracked_account].filter(Boolean))
      );
      byId.set(id, {
        ...existing,
        ...tweet,
        tracked_accounts: mergedAccounts,
        activity_timestamp: existing.activity_timestamp || tweet.created_timestamp,
      });
    } else {
      // If newly discovered via a repost of an older post, surface it near current time in Reader.
      const activityTs =
        tweet.reposted_by && tweet.created_timestamp < nowSec - 12 * 3600
          ? nowSec
          : tweet.created_timestamp;
      byId.set(id, {
        ...tweet,
        activity_timestamp: activityTs,
      });
    }
  }

  const kept = [];
  for (const tweet of byId.values()) {
    const fetchedSec = tweet.fetched_at ? Math.floor(Date.parse(tweet.fetched_at) / 1000) : tweet.created_timestamp;
    const effectiveRecent = Math.max(tweet.created_timestamp || 0, tweet.activity_timestamp || 0, fetchedSec || 0);
    if (effectiveRecent >= cutoffSec) {
      kept.push(tweet);
    }
  }

  kept.sort((a, b) => (b.activity_timestamp || b.created_timestamp) - (a.activity_timestamp || a.created_timestamp));

  return {
    updated_at: new Date(nowMs).toISOString(),
    retention_days: retentionDays,
    count: kept.length,
    tweets: kept,
  };
}

export async function runFetch({
  accountsPath = PATHS.accounts,
  statePath = PATHS.state,
  readerCachePath = PATHS.readerCache,
  pendingBatchPath = PATHS.pendingBatch,
  limitAccounts = null,
  dryRun = false,
  delayMs = REQUEST_DELAY_MS,
} = {}) {
  const accountsConfig = readJson(accountsPath);
  let accounts = Array.isArray(accountsConfig?.accounts) ? accountsConfig.accounts : [];
  if (limitAccounts && limitAccounts > 0) {
    accounts = accounts.slice(0, limitAccounts);
  }

  const state = readJson(statePath, createDefaultState);
  const existingCache = readJson(readerCachePath, { updated_at: null, tweets: [] });
  const nowMs = Date.now();
  const fetchedAtIso = new Date(nowMs).toISOString();

  const allNormalized = [];
  const accountResults = [];

  for (let i = 0; i < accounts.length; i++) {
    const account = accounts[i];
    try {
      const rawItems = await fetchAccountTimeline(account);
      const normalized = rawItems.map((item) => normalizeTweet(item, account, fetchedAtIso)).filter(Boolean);
      allNormalized.push(...normalized);
      accountResults.push({ account, ok: true, count: normalized.length });
      console.log(`[fetch] @${account}: ${normalized.length} tweets`);
    } catch (err) {
      accountResults.push({ account, ok: false, error: err.message });
      console.warn(`[fetch] @${account} failed: ${err.message}`);
    }

    if (i < accounts.length - 1 && delayMs > 0) {
      await sleep(delayMs);
    }
  }

  const succeededAccounts = accountResults.filter((r) => r.ok).length;
  if (succeededAccounts === 0 && accounts.length > 0) {
    throw new Error('All account fetches failed; aborting without overwriting state.');
  }

  const windowResult = selectNewTweetsAndUpdateState(allNormalized, state, nowMs);
  const nextCache = updateReaderCache(existingCache, allNormalized, nowMs);

  const pendingBatch = {
    fetched_at: fetchedAtIso,
    is_cold_start: windowResult.isColdStart,
    accounts_total: accounts.length,
    accounts_ok: succeededAccounts,
    account_results: accountResults,
    new_tweets_count: windowResult.newTweets.length,
    fetch_retries_per_account: FXTWITTER_RETRIES,
    next_seen_ids: windowResult.nextSeenIds,
    tweets: windowResult.newTweets,
  };

  const nextState = {
    last_brief_at: state.last_brief_at,
    last_fetch_at: fetchedAtIso,
    seen_ids: windowResult.nextSeenIds,
  };

  if (!dryRun) {
    writeJson(readerCachePath, nextCache);
    writeJson(pendingBatchPath, pendingBatch);
    // Only advance state.json immediately when there are no new tweets to summarize;
    // otherwise brief generation advances state.json once Gemini succeeds.
    if (windowResult.newTweets.length === 0) {
      writeJson(statePath, nextState);
    }
    recordRunEvent({
      stage: 'fetch',
      status: succeededAccounts === accounts.length ? 'ok' : 'degraded',
      accounts_total: accounts.length,
      accounts_ok: succeededAccounts,
      accounts_failed: accountResults.filter((result) => !result.ok).map((result) => result.account),
      source_posts: windowResult.newTweets.length,
      fetched_at: fetchedAtIso,
    });
  }

  console.log(
    `[fetch] Done: ${succeededAccounts}/${accounts.length} accounts ok, ${windowResult.newTweets.length} meaningful new tweets (coldStart=${windowResult.isColdStart}), reader cache=${nextCache.count}`
  );

  return { state: nextState, readerCache: nextCache, pendingBatch };
}
