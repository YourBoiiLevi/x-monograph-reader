import dns from 'node:dns';
import path from 'node:path';
import { ROOT_DIR, readJson, sleep, writeJson } from './utils.mjs';

// Prefer IPv4 first to avoid dual-stack TLS resets observed against FxEmbed endpoints.
dns.setDefaultResultOrder('ipv4first');

const DEFAULT_USER_AGENT =
  process.env.FETCH_USER_AGENT || 'MonographBriefReader/1.0 (+https://github.com/actions)';
const REQUEST_DELAY_MS = Number(process.env.FETCH_DELAY_MS ?? 850);
const FXTWITTER_RETRIES = Number(process.env.FXTWITTER_RETRIES ?? 4);
const VXTWITTER_RETRIES = Number(process.env.VXTWITTER_RETRIES ?? 2);
const FXTWITTER_BACKUP_THRESHOLD = Number(process.env.FXTWITTER_BACKUP_THRESHOLD ?? 3);
const RETRY_COOLDOWN_MS = Number(process.env.FETCH_RETRY_COOLDOWN_MS ?? 10_000);
const RETRYABLE_FXTWITTER_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const RETRYABLE_VXTWITTER_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const MAX_SEEN_IDS = 8000;
const READER_RETENTION_DAYS = 7;

export const PATHS = {
  accounts: path.join(ROOT_DIR, 'accounts.json'),
  state: path.join(ROOT_DIR, 'state.json'),
  readerCache: path.join(ROOT_DIR, 'data', 'reader-cache.json'),
  pendingBatch: path.join(ROOT_DIR, 'data', 'pending-batch.json'),
  dailyProgress: path.join(ROOT_DIR, 'data', 'daily-progress.json'),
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

function normalizeXUrl(url, fallbackScreenName, id) {
  if (!url) {
    return fallbackScreenName && id ? `https://x.com/${fallbackScreenName}/status/${id}` : null;
  }
  return String(url).replace(/^https?:\/\/(?:www\.)?twitter\.com\//i, 'https://x.com/');
}

function extractStatusIdFromUrl(url) {
  const match = String(url || '').match(/\/status\/(\d+)/i);
  return match ? match[1] : null;
}

function normalizeVxMediaList(mediaExtended) {
  const items = Array.isArray(mediaExtended) ? mediaExtended : [];
  return items
    .map((m) => {
      if (!m || !m.url) return null;
      return {
        id: m.id_str ? String(m.id_str) : m.id ? String(m.id) : null,
        type: m.type === 'video' || m.type === 'gif' ? m.type : 'photo',
        url: m.url,
        thumbnail_url: m.thumbnail_url || null,
        width: m.size?.width || m.width || null,
        height: m.size?.height || m.height || null,
        duration: m.duration_millis ? m.duration_millis / 1000 : m.duration || 0,
      };
    })
    .filter(Boolean);
}

function normalizeVxTweet(raw, trackedAccount, fetchedAtIso, depth = 0) {
  const rtMatch = !raw.reposted_by && raw.retweetURL ? String(raw.text || '').match(/^RT @([A-Za-z0-9_]+):\s*([\s\S]*)$/) : null;
  const retweetId = raw.retweetURL ? extractStatusIdFromUrl(raw.retweetURL) : null;
  const id = String(raw.id || (!raw.reposted_by && retweetId ? retweetId : raw.tweetID));

  const authorScreenName = rtMatch ? rtMatch[1] : raw.user_screen_name || trackedAccount;
  const authorName = rtMatch ? rtMatch[1] : raw.user_name || authorScreenName;
  const authorAvatar = rtMatch ? null : raw.user_profile_image_url || null;

  const repostedBy = raw.reposted_by
    ? {
        screen_name: raw.reposted_by.screen_name || trackedAccount,
        name: raw.reposted_by.name || raw.reposted_by.screen_name || trackedAccount,
        avatar_url: raw.reposted_by.avatar_url || null,
        url: raw.reposted_by.url || `https://x.com/${raw.reposted_by.screen_name || trackedAccount}`,
      }
    : raw.retweetURL
      ? {
          screen_name: raw.user_screen_name || trackedAccount,
          name: raw.user_name || raw.user_screen_name || trackedAccount,
          avatar_url: raw.user_profile_image_url || null,
          url: `https://x.com/${raw.user_screen_name || trackedAccount}`,
        }
      : null;

  const replyingTo = raw.replyingTo
    ? {
        screen_name: raw.replyingTo,
        status: raw.replyingToID ? String(raw.replyingToID) : null,
        url: raw.replyingToID ? `https://x.com/${raw.replyingTo}/status/${raw.replyingToID}` : null,
      }
    : null;

  const quoteRaw = raw.qrt || raw.quote;
  const quote =
    depth === 0 && quoteRaw && (quoteRaw.tweetID || quoteRaw.id)
      ? normalizeTweet(quoteRaw, trackedAccount, fetchedAtIso, 1)
      : null;

  const createdAt = raw.date || raw.created_at;
  const createdTs = Number(raw.date_epoch || raw.created_timestamp) || Math.floor(Date.parse(createdAt || fetchedAtIso) / 1000);
  const text = rtMatch ? rtMatch[2] : raw.text || '';

  return {
    id,
    url: rtMatch
      ? `https://x.com/${authorScreenName}/status/${id}`
      : normalizeXUrl(raw.tweetURL || raw.url, authorScreenName, id),
    tracked_account: trackedAccount,
    tracked_accounts: [trackedAccount],
    text,
    created_at: createdAt || new Date(createdTs * 1000).toUTCString(),
    created_timestamp: createdTs,
    activity_timestamp: createdTs,
    fetched_at: fetchedAtIso,
    lang: raw.lang || null,
    is_note_tweet: Boolean(raw.is_note_tweet),
    author: {
      screen_name: authorScreenName,
      name: authorName,
      avatar_url: authorAvatar,
      url: `https://x.com/${authorScreenName}`,
      verified: false,
    },
    reposted_by: repostedBy,
    replying_to: replyingTo,
    media: Array.isArray(raw.media_extended) ? normalizeVxMediaList(raw.media_extended) : normalizeMediaList(raw.media),
    quote,
    metrics: {
      replies: Number(raw.replies) || 0,
      reposts: Number(raw.retweets ?? raw.reposts) || 0,
      likes: Number(raw.likes) || 0,
      bookmarks: Number(raw.bookmarks) || 0,
      views: Number(raw.views) || 0,
    },
  };
}

export function normalizeTweet(raw, trackedAccount, fetchedAtIso, depth = 0) {
  if (!raw || (!raw.id && !raw.tweetID)) return null;
  if (!raw.id && raw.tweetID) {
    return normalizeVxTweet(raw, trackedAccount, fetchedAtIso, depth);
  }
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

class FetchHttpError extends Error {
  constructor(message, { status, retryable = true } = {}) {
    super(message);
    this.name = 'FetchHttpError';
    this.status = status;
    this.retryable = retryable;
  }
}

function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return 0;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.min(60_000, Math.max(0, dateMs - nowMs));
  }
  return 0;
}

function computeBackoffMs(attempt, { baseDelayMs = 1_500, maxDelayMs = 30_000, jitter = 0, retryAfterMs = 0, randomFn = Math.random } = {}) {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const jitterOffset = jitter > 0 ? Math.round(exponential * jitter * randomFn()) : 0;
  return Math.min(60_000, Math.max(retryAfterMs, exponential + jitterOffset));
}

async function fetchJsonWithRetries(
  url,
  {
    label,
    provider,
    fetchImpl = fetch,
    retries = 0,
    delayFn = sleep,
    retryableStatuses = RETRYABLE_FXTWITTER_STATUSES,
    baseDelayMs = 1_500,
    maxDelayMs = 30_000,
    jitter = 0,
    randomFn = Math.random,
    timeoutMs = 15_000,
    validatePayload,
  }
) {
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    let waitMs = null;
    try {
      const res = await fetchImpl(url, {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const retryable = retryableStatuses.has(res.status);
        const retryAfterMs = res.headers?.get ? parseRetryAfterMs(res.headers.get('retry-after')) : 0;
        const err = new FetchHttpError(`HTTP ${res.status} for ${label}`, { status: res.status, retryable });
        if (!retryable || attempt >= retries) {
          throw err;
        }
        waitMs = computeBackoffMs(attempt, { baseDelayMs, maxDelayMs, jitter, retryAfterMs, randomFn });
        console.warn(`[fetch:${provider}] ${label}: HTTP ${res.status}; retry ${attempt + 1}/${retries} in ${(waitMs / 1000).toFixed(waitMs % 1000 === 0 ? 0 : 1)}s`);
      } else {
        const payload = await res.json();
        return validatePayload(payload);
      }
    } catch (err) {
      lastError = err;
      if (err?.retryable === false || attempt >= retries) {
        throw err;
      }
      waitMs = computeBackoffMs(attempt, { baseDelayMs, maxDelayMs, jitter, randomFn });
      console.warn(`[fetch:${provider}] ${label}: ${err.message}; retry ${attempt + 1}/${retries} in ${(waitMs / 1000).toFixed(waitMs % 1000 === 0 ? 0 : 1)}s`);
    }

    await delayFn(waitMs);
  }

  throw lastError || new Error(`Failed to fetch ${label}`);
}

export async function fetchAccountTimeline(
  username,
  { fetchImpl = fetch, retries = FXTWITTER_RETRIES, delayFn = sleep, jitter = 0, randomFn = Math.random } = {}
) {
  const url = `https://api.fxtwitter.com/2/profile/${encodeURIComponent(username)}/statuses`;
  return fetchJsonWithRetries(url, {
    label: `@${username}`,
    provider: 'fxtwitter',
    fetchImpl,
    retries,
    delayFn,
    jitter,
    randomFn,
    retryableStatuses: RETRYABLE_FXTWITTER_STATUSES,
    validatePayload: (payload) => {
      if (payload && typeof payload.code === 'number' && payload.code >= 400) {
        throw new FetchHttpError(`HTTP ${payload.code} for @${username}`, {
          status: payload.code,
          retryable: RETRYABLE_FXTWITTER_STATUSES.has(payload.code),
        });
      }
      if (!payload || !Array.isArray(payload.results)) {
        throw new Error(`Unexpected response shape for @${username}`);
      }
      return payload.results;
    },
  });
}

async function fetchVxStatusById(
  statusId,
  { fetchImpl = fetch, delayFn = sleep, cache = null, timeoutMs = 8_000, enrichDelayMs = 150 } = {}
) {
  if (cache?.disabled) return null;
  const id = String(statusId);
  if (cache?.has(id)) return cache.get(id);

  if (enrichDelayMs > 0) {
    await delayFn(enrichDelayMs);
  }

  const url = `https://api.vxtwitter.com/i/status/${encodeURIComponent(id)}`;
  try {
    const tweet = await fetchJsonWithRetries(url, {
      label: `status/${id}`,
      provider: 'vxtwitter',
      fetchImpl,
      retries: 0,
      delayFn,
      timeoutMs,
      retryableStatuses: RETRYABLE_VXTWITTER_STATUSES,
      validatePayload: (payload) => {
        if (!payload || !payload.tweetID) {
          throw new Error(`Unexpected VxTwitter status shape for ${id}`);
        }
        return payload;
      },
    });
    cache?.set(id, tweet);
    return tweet;
  } catch (err) {
    cache?.set(id, null);
    if (err?.status === 429 && cache) {
      cache.disabled = true;
      console.warn('[fetch:vxtwitter] Status enrichment hit HTTP 429; disabling optional enrichment for remainder of run.');
    }
    return null;
  }
}

export async function fetchVxTwitterTimeline(
  username,
  {
    fetchImpl = fetch,
    retries = VXTWITTER_RETRIES,
    delayFn = sleep,
    jitter = 0,
    randomFn = Math.random,
    enrichTweets = false,
    seenIds = null,
    statusCache = null,
    enrichDelayMs = 150,
  } = {}
) {
  const url = `https://api.vxtwitter.com/${encodeURIComponent(username)}?with_tweets`;
  const results = await fetchJsonWithRetries(url, {
    label: `@${username}`,
    provider: 'vxtwitter',
    fetchImpl,
    retries,
    delayFn,
    jitter,
    randomFn,
    retryableStatuses: RETRYABLE_VXTWITTER_STATUSES,
    validatePayload: (payload) => {
      if (!payload || !Array.isArray(payload.latest_tweets)) {
        throw new Error(`Unexpected VxTwitter response shape for @${username}`);
      }
      return payload.latest_tweets;
    },
  });

  if (!enrichTweets) return results;

  const seenSet = seenIds instanceof Set ? seenIds : new Set((seenIds || []).map(String));
  const enriched = [];
  for (const item of results) {
    if (!item || !item.tweetID) continue;
    const rtId = item.retweetURL ? extractStatusIdFromUrl(item.retweetURL) : null;
    if (rtId) {
      if (seenSet.has(rtId)) {
        enriched.push(item);
        continue;
      }
      const fullOrig = await fetchVxStatusById(rtId, { fetchImpl, delayFn, cache: statusCache, enrichDelayMs });
      if (fullOrig) {
        enriched.push({
          ...fullOrig,
          reposted_by: {
            screen_name: item.user_screen_name || username,
            name: item.user_name || item.user_screen_name || username,
            avatar_url: item.user_profile_image_url || null,
            url: `https://x.com/${item.user_screen_name || username}`,
          },
        });
        continue;
      }
    }

    const qrtId = !item.qrt && item.qrtURL ? extractStatusIdFromUrl(item.qrtURL) : null;
    if (qrtId && !seenSet.has(String(item.tweetID))) {
      const quoted = await fetchVxStatusById(qrtId, { fetchImpl, delayFn, cache: statusCache, enrichDelayMs });
      if (quoted) {
        enriched.push({ ...item, qrt: quoted });
        continue;
      }
    }

    enriched.push(item);
  }

  return enriched;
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

export function mergeUniqueTweets(priorTweets = [], newTweets = []) {
  const byId = new Map();
  for (const tweet of priorTweets) {
    if (tweet && tweet.id) byId.set(String(tweet.id), tweet);
  }
  for (const tweet of newTweets) {
    if (tweet && tweet.id) byId.set(String(tweet.id), tweet);
  }
  return Array.from(byId.values()).sort((a, b) => (b.created_timestamp || 0) - (a.created_timestamp || 0));
}

function mergeSeenIdLists(existing = [], extra = []) {
  const ordered = new Set();
  for (const id of existing) ordered.add(String(id));
  for (const id of extra) {
    const s = String(id);
    if (ordered.has(s)) ordered.delete(s);
    ordered.add(s);
  }
  const merged = Array.from(ordered);
  return merged.length > MAX_SEEN_IDS ? merged.slice(merged.length - MAX_SEEN_IDS) : merged;
}

export async function runFetch({
  accountsPath = PATHS.accounts,
  statePath = PATHS.state,
  readerCachePath = PATHS.readerCache,
  pendingBatchPath = PATHS.pendingBatch,
  dailyProgressPath = PATHS.dailyProgress,
  runStatusPath = PATHS.runStatus,
  limitAccounts = null,
  dryRun = false,
  fullFetch = false,
  useDailyProgress = !limitAccounts,
  delayMs = REQUEST_DELAY_MS,
  cooldownMs = RETRY_COOLDOWN_MS,
  pass1Retries = Number(process.env.FXTWITTER_PASS1_RETRIES ?? Math.min(2, FXTWITTER_RETRIES)),
  pass2Retries = Number(
    process.env.FXTWITTER_PASS2_RETRIES ??
      (FXTWITTER_RETRIES <= 0 ? 0 : Math.max(1, FXTWITTER_RETRIES - Math.min(2, FXTWITTER_RETRIES)))
  ),
  vxRetries = VXTWITTER_RETRIES,
  backupThreshold = FXTWITTER_BACKUP_THRESHOLD,
  jitter = 0.25,
  enrichVxTweets = true,
  fetchImpl = fetch,
  delayFn = sleep,
  randomFn = Math.random,
  nowMs = Date.now(),
} = {}) {
  const accountsConfig = readJson(accountsPath);
  let accounts = Array.isArray(accountsConfig?.accounts) ? accountsConfig.accounts : [];
  if (limitAccounts && limitAccounts > 0) {
    accounts = accounts.slice(0, limitAccounts);
  }

  const state = readJson(statePath, createDefaultState);
  const existingCache = readJson(readerCachePath, { updated_at: null, tweets: [] });
  const fetchedAtIso = new Date(nowMs).toISOString();
  const todayUtc = fetchedAtIso.slice(0, 10);
  const existingSeenIds = new Set(Array.isArray(state.seen_ids) ? state.seen_ids.map(String) : []);
  const vxStatusCache = new Map();

  // Load same-day progress so subsequent runs only fetch accounts still missing today.
  const priorProgressRaw = useDailyProgress && !fullFetch ? readJson(dailyProgressPath, () => null) : null;
  const priorProgress = priorProgressRaw && priorProgressRaw.date === todayUtc ? priorProgressRaw : null;
  const configuredAccountSet = new Set(accounts);
  const carriedOkAccounts = Array.isArray(priorProgress?.accounts_ok)
    ? priorProgress.accounts_ok.filter((a) => configuredAccountSet.has(a))
    : [];
  const carriedOkSet = new Set(carriedOkAccounts);
  const carriedTweets = Array.isArray(priorProgress?.tweets) ? priorProgress.tweets : [];
  const carriedSeenIds = Array.isArray(priorProgress?.seen_ids) ? priorProgress.seen_ids.map(String) : [];
  const carriedProviders = priorProgress?.providers && typeof priorProgress.providers === 'object' ? { ...priorProgress.providers } : {};
  const accountsToFetch = fullFetch ? accounts : accounts.filter((a) => !carriedOkSet.has(a));

  if (carriedOkAccounts.length > 0) {
    console.log(
      `[fetch] Resuming ${todayUtc}: ${carriedOkAccounts.length}/${accounts.length} already fetched today; retrying ${accountsToFetch.length} missing account(s).`
    );
  }

  const normalizedByAccount = new Map();
  const resultsByAccount = new Map();
  const fxFailedAccounts = [];
  let fxFailureCount = 0;
  let vxBackupTriggered = false;

  const tryVxBackup = async (account) => {
    const rawItems = await fetchVxTwitterTimeline(account, {
      fetchImpl,
      retries: vxRetries,
      delayFn,
      jitter,
      randomFn,
      enrichTweets: enrichVxTweets,
      seenIds: existingSeenIds,
      statusCache: vxStatusCache,
    });
    const normalized = rawItems.map((item) => normalizeTweet(item, account, fetchedAtIso)).filter(Boolean);
    normalizedByAccount.set(account, normalized);
    resultsByAccount.set(account, { account, ok: true, provider: 'vxtwitter', count: normalized.length });
    console.log(`[fetch] @${account}: ${normalized.length} tweets (vxtwitter)`);
  };

  for (let i = 0; i < accountsToFetch.length; i++) {
    const account = accountsToFetch[i];
    if (vxBackupTriggered) {
      try {
        await tryVxBackup(account);
      } catch (vxErr) {
        // Last-resort check against FxTwitter in case VxTwitter fails on one account.
        try {
          const rawItems = await fetchAccountTimeline(account, { fetchImpl, retries: 0, delayFn, jitter, randomFn });
          const normalized = rawItems.map((item) => normalizeTweet(item, account, fetchedAtIso)).filter(Boolean);
          normalizedByAccount.set(account, normalized);
          resultsByAccount.set(account, { account, ok: true, provider: 'fxtwitter', count: normalized.length });
          console.log(`[fetch] @${account}: ${normalized.length} tweets (fxtwitter)`);
        } catch {
          resultsByAccount.set(account, { account, ok: false, provider: 'vxtwitter', error: vxErr.message });
          console.warn(`[fetch] @${account} failed (vxtwitter): ${vxErr.message}`);
        }
      }
    } else {
      try {
        const rawItems = await fetchAccountTimeline(account, {
          fetchImpl,
          retries: pass1Retries,
          delayFn,
          jitter,
          randomFn,
        });
        const normalized = rawItems.map((item) => normalizeTweet(item, account, fetchedAtIso)).filter(Boolean);
        normalizedByAccount.set(account, normalized);
        resultsByAccount.set(account, { account, ok: true, provider: 'fxtwitter', count: normalized.length });
        console.log(`[fetch] @${account}: ${normalized.length} tweets`);
      } catch (err) {
        fxFailureCount += 1;
        fxFailedAccounts.push(account);
        resultsByAccount.set(account, { account, ok: false, provider: 'fxtwitter', error: err.message });
        console.warn(`[fetch] @${account} failed on FxTwitter (${fxFailureCount}/${backupThreshold} before backup switchover): ${err.message}`);

        if (backupThreshold > 0 && fxFailureCount >= backupThreshold) {
          vxBackupTriggered = true;
          console.warn(`[fetch] FxTwitter failed for ${fxFailureCount} accounts (threshold ${backupThreshold}); switching remaining and failed accounts to VxTwitter backup.`);
        }
      }
    }

    if (i < accountsToFetch.length - 1 && delayMs > 0) {
      await delayFn(delayMs);
    }
  }

  // Pass 2: recover transient FxTwitter failures after a cooldown, or rescue via VxTwitter backup.
  if (fxFailedAccounts.length > 0) {
    if (!vxBackupTriggered && cooldownMs > 0) {
      console.log(`[fetch] Waiting ${(cooldownMs / 1000).toFixed(cooldownMs % 1000 === 0 ? 0 : 1)}s cooldown before retrying ${fxFailedAccounts.length} failed FxTwitter account(s)...`);
      await delayFn(cooldownMs);
    }

    for (let i = 0; i < fxFailedAccounts.length; i++) {
      const account = fxFailedAccounts[i];
      if (!vxBackupTriggered) {
        try {
          const rawItems = await fetchAccountTimeline(account, {
            fetchImpl,
            retries: pass2Retries,
            delayFn,
            jitter,
            randomFn,
          });
          const normalized = rawItems.map((item) => normalizeTweet(item, account, fetchedAtIso)).filter(Boolean);
          normalizedByAccount.set(account, normalized);
          resultsByAccount.set(account, { account, ok: true, provider: 'fxtwitter', retried: true, count: normalized.length });
          console.log(`[fetch] @${account} recovered on FxTwitter retry pass: ${normalized.length} tweets`);
          if (i < fxFailedAccounts.length - 1 && delayMs > 0) await delayFn(delayMs);
          continue;
        } catch (retryErr) {
          console.warn(`[fetch] @${account} still failed on FxTwitter retry pass (${retryErr.message}); falling back to VxTwitter.`);
        }
      }

      try {
        await tryVxBackup(account);
      } catch (vxErr) {
        resultsByAccount.set(account, { account, ok: false, provider: 'vxtwitter', error: vxErr.message });
        console.warn(`[fetch] @${account} failed on VxTwitter backup: ${vxErr.message}`);
      }

      if (i < fxFailedAccounts.length - 1 && delayMs > 0) {
        await delayFn(delayMs);
      }
    }
  }

  const allNormalized = [];
  const accountResults = [];
  for (const account of accounts) {
    if (carriedOkSet.has(account) && !normalizedByAccount.has(account)) {
      accountResults.push({ account, ok: true, provider: 'carried', carried: true, count: 0 });
      continue;
    }
    const items = normalizedByAccount.get(account);
    if (items) allNormalized.push(...items);
    const result = resultsByAccount.get(account);
    if (result) accountResults.push(result);
  }

  const succeededAccountsThisRun = accountsToFetch.filter((a) => resultsByAccount.get(a)?.ok).length;
  if (accountsToFetch.length > 0 && succeededAccountsThisRun === 0 && carriedOkAccounts.length === 0) {
    throw new Error('All account fetches failed; aborting without overwriting state.');
  }

  const mergedOkSet = new Set(carriedOkAccounts);
  for (const account of accountsToFetch) {
    if (resultsByAccount.get(account)?.ok) mergedOkSet.add(account);
  }
  const mergedOkAccounts = accounts.filter((a) => mergedOkSet.has(a));
  const succeededAccounts = mergedOkAccounts.length;

  const providerCounts = { ...carriedProviders };
  for (const r of resultsByAccount.values()) {
    if (r.ok && r.provider) {
      providerCounts[r.provider] = (providerCounts[r.provider] || 0) + 1;
    }
  }

  const windowResult = selectNewTweetsAndUpdateState(allNormalized, state, nowMs);
  const mergedTweets = mergeUniqueTweets(carriedTweets, windowResult.newTweets);
  const mergedSeenIds = mergeSeenIdLists(carriedSeenIds, windowResult.nextSeenIds);
  const nextCache = updateReaderCache(existingCache, allNormalized, nowMs);

  const briefsGeneratedToday = Number(priorProgress?.briefs_generated ?? 0);
  const lastBriefAccountsOk = Number(priorProgress?.last_brief_accounts_ok ?? 0);

  const nextDailyProgress = {
    date: todayUtc,
    accounts_total: accounts.length,
    accounts_ok: mergedOkAccounts,
    providers: providerCounts,
    tweets: mergedTweets,
    seen_ids: mergedSeenIds,
    briefs_generated: briefsGeneratedToday,
    last_brief_accounts_ok: lastBriefAccountsOk,
    last_brief_at: priorProgress?.last_brief_at ?? null,
    last_brief_slug: priorProgress?.last_brief_slug ?? null,
    updated_at: fetchedAtIso,
  };

  const pendingBatch = {
    date: todayUtc,
    fetched_at: fetchedAtIso,
    is_cold_start: windowResult.isColdStart,
    accounts_total: accounts.length,
    accounts_ok: succeededAccounts,
    accounts_ok_list: mergedOkAccounts,
    accounts_fetched_this_run: succeededAccountsThisRun,
    accounts_carried: carriedOkAccounts.length,
    briefs_generated_today: briefsGeneratedToday,
    last_brief_accounts_ok: lastBriefAccountsOk,
    providers: providerCounts,
    vx_backup_triggered: vxBackupTriggered,
    account_results: accountResults,
    new_tweets_count: mergedTweets.length,
    new_tweets_this_run: windowResult.newTweets.length,
    fetch_retries_per_account: FXTWITTER_RETRIES,
    next_seen_ids: mergedSeenIds,
    tweets: mergedTweets,
  };

  const nextState = {
    last_brief_at: state.last_brief_at,
    last_fetch_at: fetchedAtIso,
    seen_ids: mergedSeenIds,
  };

  if (!dryRun) {
    writeJson(readerCachePath, nextCache);
    writeJson(pendingBatchPath, pendingBatch);
    if (useDailyProgress && !fullFetch) {
      writeJson(dailyProgressPath, nextDailyProgress);
    }
    // Only advance state.json immediately when there are no new tweets to summarize;
    // otherwise brief generation advances state.json once Gemini succeeds.
    if (mergedTweets.length === 0) {
      writeJson(statePath, nextState);
    }
    recordRunEvent(
      {
        stage: 'fetch',
        status: succeededAccounts === accounts.length ? 'ok' : 'degraded',
        accounts_total: accounts.length,
        accounts_ok: succeededAccounts,
        accounts_fetched_this_run: succeededAccountsThisRun,
        accounts_carried: carriedOkAccounts.length,
        accounts_failed: accountResults.filter((result) => !result.ok).map((result) => result.account),
        providers: providerCounts,
        vx_backup_triggered: vxBackupTriggered,
        source_posts: mergedTweets.length,
        fetched_at: fetchedAtIso,
      },
      runStatusPath
    );
  }

  console.log(
    `[fetch] Done: ${succeededAccounts}/${accounts.length} accounts ok (${succeededAccountsThisRun} new, ${carriedOkAccounts.length} carried), ${mergedTweets.length} meaningful tweets today (coldStart=${windowResult.isColdStart}), reader cache=${nextCache.count}`
  );

  return { state: nextState, readerCache: nextCache, pendingBatch, dailyProgress: nextDailyProgress };
}
