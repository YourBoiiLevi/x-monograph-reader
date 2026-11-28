# X Monograph — Daily Brief & Reader

Lightweight, zero-cost, serverless X/Twitter aggregator powered by FxEmbed, Gemini (`gemini-4-hydrogen`), GitHub Actions, and GitHub Pages.

## Features

- **FxEmbed Fetcher (`src/fetch.mjs`)**: Polls configured accounts in `accounts.json` with polite delays, retries, and per-account fault isolation.
- **Exact Windowing (`state.json`)**: Tracks `seen_ids` and `last_brief_at` to avoid missed tweets from cron drift and handles retweets carrying original timestamps (with a 24h cutoff on cold start).
- **Gemini Synthesis (`src/summarize.mjs`)**: Uses `@google/genai` (`gemini-4-hydrogen`) with structured JSON output and a strict monograph HTML design system, validating all cited `<tweet-card id="...">` placeholders against fetched tweets.
- **Static Site + RSS 2.0 (`src/build.mjs`)**: Pre-renders tweet cards for dark-mode web viewing (`dist/index.html`, `dist/briefs/<slug>/`, `dist/archive/`) and converts them to universal `<blockquote>` + media HTML inside `dist/feed.xml`.
- **Client-Side Reader (`dist/reader/`)**: Monochrome dark-mode reader over the rolling 7-day cache (`dist/data/tweets.json`) with account filters, keyword search (`/`), repost/media/unread toggles, `j`/`k`/`m`/`o` shortcuts, and `localStorage` read tracking.

## Commands

```bash
npm run fetch   # Fetch timelines, update data/reader-cache.json & data/pending-batch.json
npm run brief   # Synthesize pending tweets via Gemini (requires GEMINI_API_KEY)
npm run build   # Build static site & feed.xml into dist/
npm run run     # Run fetch -> brief -> build end-to-end
npm test        # Run unit tests
```
