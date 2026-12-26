import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { PATHS, createDefaultState, recordRunEvent } from './fetch.mjs';
import { readJson, sanitizeBriefHtml, sleep, writeJson } from './utils.mjs';

export const GEMINI_MODEL = 'gemini-4-hydrogen';
export const FALLBACK_GEMINI_MODEL = 'gemini-3.8-flash';
const PRIMARY_MAX_ATTEMPTS = Number(process.env.GEMINI_PRIMARY_ATTEMPTS ?? 6);
const FALLBACK_MAX_ATTEMPTS = Number(process.env.GEMINI_FALLBACK_ATTEMPTS ?? 3);
const MAX_OUTPUT_TOKENS = Number(process.env.GEMINI_MAX_OUTPUT_TOKENS ?? 65536);

const BRIEF_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Concise, authoritative editorial title for the daily brief (6-12 words, no emojis).',
    },
    subtitle: {
      type: Type.STRING,
      description: 'One-sentence deck summarizing the overarching theme of the window.',
    },
    tldr: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 to 5 high-signal bullet takeaways.',
    },
    tags: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '2 to 6 short topic tags (e.g. "AI Systems", "Silicon", "Policy").',
    },
    bodyHtml: {
      type: Type.STRING,
      description:
        'Expressive semantic HTML using the monograph design system cheatsheet and <tweet-card id="..."></tweet-card> citations.',
    },
  },
  required: ['title', 'subtitle', 'tldr', 'tags', 'bodyHtml'],
};

const SYSTEM_INSTRUCTION = `You are the editor of a technical research monograph synthesizing primary signals from engineers, AI researchers, semiconductor analysts, commentators, and builders on X.

Write in a crisp, analytical, monochrome engineering-monograph style: zero hype, zero emojis, zero filler. Connect related threads across accounts, contrast disagreements, and preserve concrete technical numbers, model names, benchmarks, and hardware details.

## DESIGN SYSTEM CHEATSHEET FOR bodyHtml:
Use ONLY clean semantic HTML fragments (no <html>, <head>, <body>, <style>, <script>, or inline style="..." attributes):
1. Sections: Group into 2-5 thematic <section> blocks, each starting with <h2>01 / Theme Title</h2> (numbered 01, 02, ...). Use <h3> for subtopics.
2. Prose & Lists: Use <p>, <ul>, <ol>, <strong>, <code> for technical identifiers.
3. Callouts: Highlight critical signals, caveats, or consensus shifts with:
   <aside class="callout"><p class="callout-label">SIGNAL</p><p>...</p></aside>
4. Accordions: Use <details class="monograph-details"><summary>Topic / Deep Dive</summary>...</details> for secondary threads, technical minutiae, or supporting evidence.
5. Comparison Tables: When multiple models, chips, releases, or viewpoints are discussed, use clean <table><thead><tr><th>...</th></tr></thead><tbody><tr><td>...</td></tr></tbody></table>.
6. Tweet Citations: Embed primary tweets inline on their own line using:
   <tweet-card id="EXACT_TWEET_ID"></tweet-card>
   CRITICAL RULES FOR CITATIONS:
   - ONLY use tweet IDs that appear verbatim in the provided input JSON.
   - NEVER invent, modify, or guess a tweet ID.
   - Cite 4-12 of the highest-signal tweets where they directly substantiate a point.

## Editorial Voice & Depth
Write like a sharp, slightly skeptical (but not unenthusiastic about what they're writing on), deeply technical industry insider writing a morning memo for smart peers - think dry, conversational, and opinionated-with-receipts (closer to MG Siegler's parenthetical wit than a neutral wire service, but grounded and never unhinged or trying too hard to be funny).

Style rules:
   - **No wire-service openers:** Never open a section with "Debate centered on...", "Signals pointed to...", "Discussion focused on...", or "It remains to be seen...". Start directly with the concrete claim, benchmark, or tension, and no unnecessary hedging.
   - **High technical density, low formality:** Keep exact numbers, hardware specs, kernel metrics, and paper details, but write in natural, punchy human cadence. Mix crisp short sentences with analytical paragraphs.
   - **Dry wit via contrast & asides:** Use occasional parenthetical asides '(which raises the awkward question of where the DRAM is supposed to come from)' or deadpan one-sentence kickers to highlight contradictions, hype vs. reality, or convenient timing. Zero exclamation marks, zero puns, zero cringe sarcasm.
   - **Thorough coverage:** Don't over-compress 100+ posts into just 3–4 tiny summaries. Give major stories 2–4 substantive paragraphs with interleaved <tweet-card> receipts, and include a final **"Long Tail"** section (bulleted with inline links/cards) to catch interesting standalone posts, smaller paper/news drops, and side debates that didn't fit the main themes.
   - **Complete delivery:** Finish the entire JSON object and close every HTML element. Cover the full supplied post set; do not stop after the first few themes.
`;

export function formatTweetsForPrompt(tweets) {
  return tweets.map((t) => ({
    id: t.id,
    author: `@${t.author?.screen_name}`,
    author_name: t.author?.name,
    tracked_account: `@${t.tracked_account}`,
    reposted_by: t.reposted_by ? `@${t.reposted_by.screen_name}` : null,
    replying_to: t.replying_to ? `@${t.replying_to.screen_name}` : null,
    created_at: t.created_at,
    text: t.text,
    media_count: t.media?.length || 0,
    media_types: (t.media || []).map((m) => m.type),
    quote: t.quote
      ? {
          id: t.quote.id,
          author: `@${t.quote.author?.screen_name}`,
          text: t.quote.text,
        }
      : null,
    metrics: {
      likes: t.metrics?.likes || 0,
      reposts: t.metrics?.reposts || 0,
      replies: t.metrics?.replies || 0,
      views: t.metrics?.views || 0,
    },
  }));
}

export function validateAndNormalizeBrief(rawBrief, tweetsById) {
  if (!rawBrief || typeof rawBrief !== 'object') {
    throw new Error('Gemini returned non-object brief payload.');
  }

  const title = String(rawBrief.title || '').trim();
  const subtitle = String(rawBrief.subtitle || '').trim();
  const tldr = Array.isArray(rawBrief.tldr)
    ? rawBrief.tldr.map((s) => String(s).trim()).filter(Boolean).slice(0, 6)
    : [];
  const tags = Array.isArray(rawBrief.tags)
    ? rawBrief.tags.map((s) => String(s).trim()).filter(Boolean).slice(0, 8)
    : [];

  if (!title || !rawBrief.bodyHtml) {
    throw new Error('Brief payload missing required title or bodyHtml.');
  }

  let bodyHtml = sanitizeBriefHtml(String(rawBrief.bodyHtml));
  const citedIds = [];
  const invalidIds = [];

  // Match <tweet-card id="123"></tweet-card>, <tweet-card id='123' />, etc.
  const cardTagRe = /<tweet-card\b([^>]*?)(?:\/>|>\s*<\/tweet-card>)/gi;
  bodyHtml = bodyHtml.replace(cardTagRe, (_full, attrs) => {
    const idMatch = attrs.match(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const id = idMatch ? (idMatch[1] || idMatch[2] || idMatch[3] || '').trim() : '';
    if (id && tweetsById.has(id)) {
      if (!citedIds.includes(id)) citedIds.push(id);
      return `<tweet-card id="${id}"></tweet-card>`;
    }
    if (id) invalidIds.push(id);
    return '';
  });

  if (invalidIds.length > 0) {
    console.warn(`[brief] Stripped ${invalidIds.length} invalid/hallucinated tweet-card IDs: ${invalidIds.join(', ')}`);
  }

  return {
    title,
    subtitle,
    tldr,
    tags,
    bodyHtml: bodyHtml.trim(),
    citedIds,
    invalidIds,
  };
}

export function nextBriefSlug(briefsDir, dateObj = new Date()) {
  const baseDate = dateObj.toISOString().slice(0, 10);
  if (!fs.existsSync(path.join(briefsDir, `${baseDate}.json`))) {
    return baseDate;
  }
  let n = 2;
  while (fs.existsSync(path.join(briefsDir, `${baseDate}-${n}.json`))) {
    n++;
  }
  return `${baseDate}-${n}`;
}

function isRetryableGeminiError(err) {
  const status = Number(err?.status || err?.code);
  return [408, 429, 500, 502, 503, 504].includes(status) || /UNAVAILABLE|RESOURCE_EXHAUSTED|429|503|fetch failed|timed? ?out/i.test(err?.message || '');
}

export function maximumThinkingLevel(model) {
  // Gemini 3.8 Flash's highest supported level is HIGH; Hydrogen accepts XHIGH.
  return /flash/i.test(model) ? ThinkingLevel.HIGH : ThinkingLevel.XHIGH;
}

async function generateWithRetries(ai, model, userPrompt, maxAttempts) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: userPrompt,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: BRIEF_SCHEMA,
          temperature: 0.35,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          thinkingConfig: { thinkingLevel: maximumThinkingLevel(model) },
        },
      });
      const finishReason = response.candidates?.[0]?.finishReason;
      if (finishReason === 'MAX_TOKENS') {
        throw new Error(`Model output was truncated at ${MAX_OUTPUT_TOKENS} tokens.`);
      }
      return response;
    } catch (err) {
      lastError = err;
      const retryable = isRetryableGeminiError(err) || /output was truncated/i.test(err?.message || '');
      if (!retryable || attempt === maxAttempts) break;
      const waitMs = Math.min(120_000, 10_000 * 2 ** (attempt - 1));
      console.warn(`[brief] ${model} transient error (attempt ${attempt}/${maxAttempts}), retrying in ${waitMs / 1000}s: ${err.message}`);
      await sleep(waitMs);
    }
  }
  throw lastError || new Error(`${model} request failed.`);
}

export async function generateBriefFromTweets(
  tweets,
  {
    apiKey = process.env.GEMINI_API_KEY,
    model = process.env.BRIEF_PRIMARY_MODEL || GEMINI_MODEL,
    fallbackModel = process.env.BRIEF_FALLBACK_MODEL || FALLBACK_GEMINI_MODEL,
  } = {}
) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set.');
  }

  const ai = new GoogleGenAI({ apiKey });
  const promptPayload = formatTweetsForPrompt(tweets);

  // Do not silently discard posts. The model supports a large context window, and the
  // source count recorded in the brief must be exactly the prompt's source count.
  const userPrompt = `Synthesize all ${promptPayload.length} new posts from our tracked X accounts into today's engineering & research monograph brief.\n\nINPUT_TWEETS_JSON:\n${JSON.stringify(promptPayload, null, 2)}`;

  let response;
  let selectedModel = model;
  try {
    response = await generateWithRetries(ai, model, userPrompt, PRIMARY_MAX_ATTEMPTS);
  } catch (primaryError) {
    if (!fallbackModel || fallbackModel === model || !isRetryableGeminiError(primaryError)) throw primaryError;
    console.warn(`[brief] ${model} exhausted ${PRIMARY_MAX_ATTEMPTS} attempts; falling back to ${fallbackModel}.`);
    selectedModel = fallbackModel;
    response = await generateWithRetries(ai, fallbackModel, userPrompt, FALLBACK_MAX_ATTEMPTS);
  }

  const text = response.text;
  if (!text) {
    throw new Error('Gemini returned empty response text.');
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Failed to parse Gemini JSON response: ${err.message}`);
  }

  const tweetsById = new Map(tweets.map((t) => [String(t.id), t]));
  return { ...validateAndNormalizeBrief(parsed, tweetsById), model: selectedModel, sourcePostsSupplied: promptPayload.length };
}

export function shouldGenerateDailyBrief(batch, {
  now = new Date(),
  minAccounts = Number(process.env.BRIEF_MIN_ACCOUNTS ?? Math.max(1, Math.ceil((batch.accounts_total || 1) * 0.72))),
  maxPerDay = Number(process.env.BRIEF_MAX_PER_DAY ?? 2),
  upgradeMinAccounts = Number(process.env.BRIEF_UPGRADE_MIN_ACCOUNTS ?? 2),
} = {}) {
  const total = Number(batch.accounts_total ?? 0);
  const ok = Number(batch.accounts_ok ?? 0);
  const todayUtc = now.toISOString().slice(0, 10);

  if (ok < minAccounts) {
    return {
      action: 'error',
      reason: `Only ${ok}/${total} accounts fetched; waiting for minimum ${minAccounts}.`,
    };
  }

  if (batch.date && batch.date === todayUtc) {
    const briefsToday = Number(batch.briefs_generated_today ?? 0);
    const prevOk = Number(batch.last_brief_accounts_ok ?? 0);

    if (briefsToday >= maxPerDay) {
      return {
        action: 'skip',
        reason: `Already generated ${briefsToday}/${maxPerDay} briefs for ${todayUtc}; skipping.`,
      };
    }

    if (briefsToday > 0 && prevOk >= total && total > 0) {
      return {
        action: 'skip',
        reason: `${todayUtc} already has a complete (${prevOk}/${total}) brief; skipping.`,
      };
    }

    if (briefsToday > 0) {
      const gained = ok - prevOk;
      const reachedComplete = total > 0 && ok >= total && prevOk < total;
      if (!reachedComplete && gained < upgradeMinAccounts) {
        return {
          action: 'skip',
          reason: `${todayUtc} brief already covers ${prevOk}/${total}; current coverage is ${ok}/${total} (+${gained} < ${upgradeMinAccounts}). Waiting for more coverage before regenerating.`,
        };
      }
    }
  }

  return { action: 'generate', reason: '' };
}

export async function runBrief({
  pendingBatchPath = PATHS.pendingBatch,
  dailyProgressPath = PATHS.dailyProgress,
  statePath = PATHS.state,
  runStatusPath = PATHS.runStatus,
  briefsDir = PATHS.briefsDir,
  apiKey = process.env.GEMINI_API_KEY,
  dryRun = false,
  targetDate = null,
  deferState = false,
  now = new Date(),
  generateFn = generateBriefFromTweets,
} = {}) {
  const batch = readJson(pendingBatchPath, null);
  if (!batch || !Array.isArray(batch.tweets)) {
    console.log('[brief] No pending batch found; skipping.');
    return null;
  }

  const sourceTweets = targetDate
    ? batch.tweets.filter((tweet) => new Date((tweet.created_timestamp || 0) * 1000).toISOString().slice(0, 10) === targetDate)
    : batch.tweets;

  if (sourceTweets.length === 0) {
    console.log(targetDate ? `[brief] No pending tweets for ${targetDate}; skipping.` : '[brief] Zero meaningful new tweets in pending batch; skipping brief generation and RSS update.');
    return null;
  }

  if (batch.tweets.length === 0) {
    console.log('[brief] Zero meaningful new tweets in pending batch; skipping brief generation and RSS update.');
    return null;
  }

  if (targetDate) {
    const requiredAccounts = Number(process.env.BRIEF_MIN_ACCOUNTS ?? Math.max(1, Math.ceil((batch.accounts_total || 1) * 0.72)));
    if (batch.accounts_ok < requiredAccounts) {
      throw new Error(`Only ${batch.accounts_ok}/${batch.accounts_total} accounts fetched; waiting for minimum ${requiredAccounts}.`);
    }
  } else {
    const decision = shouldGenerateDailyBrief(batch, { now });
    if (decision.action === 'error') {
      throw new Error(decision.reason);
    }
    if (decision.action === 'skip') {
      console.log(`[brief] ${decision.reason}`);
      return null;
    }
  }

  // A previously completed date is still included in a recovery window so its
  // source IDs can be marked seen, but it must not create a duplicate issue.
  if (targetDate && fs.existsSync(path.join(briefsDir, `${targetDate}.json`))) {
    console.log(`[brief] ${targetDate} already has a published brief; marking ${sourceTweets.length} source posts processed.`);
    return { processedTweetIds: sourceTweets.map((tweet) => String(tweet.id)), skippedExisting: true };
  }

  console.log(`[brief] Synthesizing ${sourceTweets.length} tweets (${batch.accounts_ok}/${batch.accounts_total} accounts) with ${process.env.BRIEF_PRIMARY_MODEL || GEMINI_MODEL}...`);
  const validated = await generateFn(sourceTweets, { apiKey });

  const slug = nextBriefSlug(briefsDir, targetDate ? new Date(`${targetDate}T12:00:00.000Z`) : now);
  const tweetsById = new Map(sourceTweets.map((t) => [String(t.id), t]));
  const archivedTweets = {};
  for (const id of validated.citedIds) {
    archivedTweets[id] = tweetsById.get(id);
  }

  const isUpgrade = !targetDate && Number(batch.briefs_generated_today ?? 0) > 0;
  const briefRecord = {
    slug,
    date: slug.slice(0, 10),
    generated_at: now.toISOString(),
    model: validated.model,
    title: validated.title,
    subtitle: validated.subtitle,
    tldr: validated.tldr,
    tags: validated.tags,
    bodyHtml: validated.bodyHtml,
    citedIds: validated.citedIds,
    tweets: archivedTweets,
    stats: {
      source_tweets: sourceTweets.length,
      source_posts_supplied: validated.sourcePostsSupplied,
      accounts_ok: batch.accounts_ok,
      accounts_total: batch.accounts_total,
      is_cold_start: Boolean(batch.is_cold_start),
      is_upgrade: isUpgrade,
    },
  };

  if (!dryRun) {
    writeJson(path.join(briefsDir, `${slug}.json`), briefRecord);

    if (!deferState) {
      const state = readJson(statePath, createDefaultState);
      const nextState = {
        last_brief_at: now.toISOString(),
        last_fetch_at: batch.fetched_at || state.last_fetch_at,
        seen_ids: Array.isArray(batch.next_seen_ids) ? batch.next_seen_ids : state.seen_ids,
      };
      writeJson(statePath, nextState);

      const nextBriefsToday = Number(batch.briefs_generated_today ?? 0) + 1;
      const existingProgress = readJson(dailyProgressPath, () => null);
      if (existingProgress && batch.date && existingProgress.date === batch.date) {
        writeJson(dailyProgressPath, {
          ...existingProgress,
          briefs_generated: nextBriefsToday,
          last_brief_accounts_ok: batch.accounts_ok,
          last_brief_at: now.toISOString(),
          last_brief_slug: slug,
          updated_at: now.toISOString(),
        });
      }

      // Keep accumulated tweets in pending-batch only as metadata for same-day upgrades;
      // update counters so repeated `npm run brief` does not duplicate the same coverage.
      writeJson(pendingBatchPath, {
        ...batch,
        briefs_generated_today: nextBriefsToday,
        last_brief_accounts_ok: batch.accounts_ok,
        consumed_at: now.toISOString(),
      });
    }
    recordRunEvent(
      {
        stage: 'brief',
        status: batch.accounts_ok >= batch.accounts_total ? 'ok' : 'degraded',
        model: validated.model,
        fallback_model: process.env.BRIEF_FALLBACK_MODEL || FALLBACK_GEMINI_MODEL,
        accounts_total: batch.accounts_total,
        accounts_ok: batch.accounts_ok,
        source_posts: batch.tweets.length,
        source_posts_supplied: validated.sourcePostsSupplied,
        cited_posts: validated.citedIds.length,
        is_upgrade: isUpgrade,
        slug,
      },
      runStatusPath
    );
  }

  console.log(`[brief] Generated ${slug} ("${validated.title}"), cited ${validated.citedIds.length} tweets (${batch.accounts_ok}/${batch.accounts_total} accounts).`);
  return { ...briefRecord, processedTweetIds: sourceTweets.map((tweet) => String(tweet.id)) };
}

export function finalizeBackfill({
  pendingBatchPath = PATHS.pendingBatch,
  statePath = PATHS.state,
  runStatusPath = PATHS.runStatus,
  processedTweetIds = [],
} = {}) {
  const batch = readJson(pendingBatchPath, null);
  if (!batch) throw new Error('No pending batch found to finalize.');
  const state = readJson(statePath, createDefaultState);
  const processed = new Set(processedTweetIds.map(String));
  const deferred = (batch.tweets || []).filter((tweet) => !processed.has(String(tweet.id))).map((tweet) => String(tweet.id));
  const nextSeenIds = (batch.next_seen_ids || state.seen_ids || []).filter((id) => !deferred.includes(String(id)));
  const now = new Date().toISOString();
  writeJson(statePath, {
    last_brief_at: now,
    last_fetch_at: batch.fetched_at || state.last_fetch_at,
    seen_ids: nextSeenIds,
  });
  writeJson(pendingBatchPath, { ...batch, tweets: [], consumed_at: now, deferred_tweet_ids: deferred });
  recordRunEvent({ stage: 'backfill', status: 'ok', processed_posts: processed.size, deferred_posts: deferred.length }, runStatusPath);
}
