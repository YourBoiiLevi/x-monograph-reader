import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';
import { PATHS, createDefaultState } from './fetch.mjs';
import { readJson, sanitizeBriefHtml, sleep, writeJson } from './utils.mjs';

export const GEMINI_MODEL = 'gemini-4-hydrogen';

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

export async function generateBriefFromTweets(tweets, { apiKey = process.env.GEMINI_API_KEY, model = GEMINI_MODEL } = {}) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set.');
  }

  const ai = new GoogleGenAI({ apiKey });
  const promptPayload = formatTweetsForPrompt(tweets);

  // Cap payload if a massive burst arrives (>180 tweets) by prioritizing high-engagement + diverse accounts.
  const boundedPayload =
    promptPayload.length > 180
      ? [...promptPayload]
          .sort((a, b) => (b.metrics.likes + b.metrics.reposts * 2) - (a.metrics.likes + a.metrics.reposts * 2))
          .slice(0, 180)
      : promptPayload;

  const userPrompt = `Synthesize the following ${boundedPayload.length} new posts from our tracked X accounts into today's engineering & research monograph brief.\n\nINPUT_TWEETS_JSON:\n${JSON.stringify(boundedPayload, null, 2)}`;

  const maxAttempts = 4;
  let response = null;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      response = await ai.models.generateContent({
        model,
        contents: userPrompt,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: BRIEF_SCHEMA,
          temperature: 0.35,
        },
      });
      break;
    } catch (err) {
      lastError = err;
      const status = err?.status || err?.code;
      const isRetryable = [429, 500, 502, 503, 504].includes(Number(status)) || /503|UNAVAILABLE|429|fetch failed/i.test(err?.message || '');
      if (!isRetryable || attempt === maxAttempts) {
        throw err;
      }
      const waitMs = attempt * 10000;
      console.warn(`[brief] Gemini transient error (status=${status}, attempt ${attempt}/${maxAttempts}), retrying in ${waitMs / 1000}s...`);
      await sleep(waitMs);
    }
  }

  if (!response) {
    throw lastError || new Error('Gemini request failed.');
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
  return validateAndNormalizeBrief(parsed, tweetsById);
}

export async function runBrief({
  pendingBatchPath = PATHS.pendingBatch,
  statePath = PATHS.state,
  briefsDir = PATHS.briefsDir,
  apiKey = process.env.GEMINI_API_KEY,
  dryRun = false,
} = {}) {
  const batch = readJson(pendingBatchPath, null);
  if (!batch || !Array.isArray(batch.tweets)) {
    console.log('[brief] No pending batch found; skipping.');
    return null;
  }

  if (batch.tweets.length === 0) {
    console.log('[brief] Zero meaningful new tweets in pending batch; skipping brief generation and RSS update.');
    return null;
  }

  console.log(`[brief] Synthesizing ${batch.tweets.length} new tweets with ${GEMINI_MODEL}...`);
  const validated = await generateBriefFromTweets(batch.tweets, { apiKey });

  const now = new Date();
  const slug = nextBriefSlug(briefsDir, now);
  const tweetsById = new Map(batch.tweets.map((t) => [String(t.id), t]));
  const archivedTweets = {};
  for (const id of validated.citedIds) {
    archivedTweets[id] = tweetsById.get(id);
  }

  const briefRecord = {
    slug,
    date: slug.slice(0, 10),
    generated_at: now.toISOString(),
    model: GEMINI_MODEL,
    title: validated.title,
    subtitle: validated.subtitle,
    tldr: validated.tldr,
    tags: validated.tags,
    bodyHtml: validated.bodyHtml,
    citedIds: validated.citedIds,
    tweets: archivedTweets,
    stats: {
      source_tweets: batch.tweets.length,
      accounts_ok: batch.accounts_ok,
      accounts_total: batch.accounts_total,
      is_cold_start: Boolean(batch.is_cold_start),
    },
  };

  if (!dryRun) {
    writeJson(path.join(briefsDir, `${slug}.json`), briefRecord);

    const state = readJson(statePath, createDefaultState);
    const nextState = {
      last_brief_at: now.toISOString(),
      last_fetch_at: batch.fetched_at || state.last_fetch_at,
      seen_ids: Array.isArray(batch.next_seen_ids) ? batch.next_seen_ids : state.seen_ids,
    };
    writeJson(statePath, nextState);
    // Clear pending tweets so repeated `npm run brief` does not duplicate the same batch.
    writeJson(pendingBatchPath, { ...batch, tweets: [], consumed_at: now.toISOString() });
  }

  console.log(`[brief] Generated ${slug} ("${validated.title}"), cited ${validated.citedIds.length} tweets.`);
  return briefRecord;
}
