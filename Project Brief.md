## Goal
Build and deploy a lightweight, zero-cost, serverless Twitter/X aggregator that:
1. Periodically fetches recent tweets from ~15–20 public X accounts via GitHub Actions.
2. Uses Gemini to synthesize new tweets into an engaging, well-designed daily brief.
3. Publishes the briefs to a clean **GitHub Pages static site** AND an **RSS feed (`feed.xml`)** containing full brief content so I can read it directly in an RSS reader.
4. Includes a standalone **Reader UI (`/reader`)** on the static site so I can browse, filter, and search the raw latest tweets from those accounts myself.

## Autonomy & Approach
You have full freedom to design the architecture, file structure,  and build pipeline. Keep the codebase **small, minimal, fast, and foolproof**—avoid heavy JS frameworks. Experiment directly with the live APIs locally first so your schemas and templates match real data before locking things down.

---

## Key Technical Context & Guardrails (Don't-Hit-These-Footguns)

### 1. Fetching Tweets
- Use FxEmbed's public JSON API (`https://api.fxtwitter.com/2/profile/{username}/statuses`) with a polite custom `User-Agent` and a small delay between requests. Inspect a live response first to see the exact structure (text, timestamps, media URLs, quote tweets, retweets, pinned tweets).
- **Exact Windowing / No Duplicates:** Do not rely on a naive `now - 24h` filter—GitHub Actions crons can drift by 15–60 minutes, and retweets/pinned tweets often carry the *original* tweet's old timestamp. Maintain a committed state file (e.g., `state.json` tracking `seen_ids` and `last_brief_at`) so each brief captures *only* genuinely new activity since the last brief (with a 24h cutoff on the very first cold-start run).
- Skip generating a brief (and don't push to RSS) if a run finds no meaningful new tweets. Wrap per-account fetches in error handling so one failed account doesn't break the whole run.

### 2. Gemini Brief Generation
- Use the `@google/genai` SDK with **`gemini-4-hydrogen`**.
- Have Gemini output structured metadata (title, TL;DR, tags) + expressive semantic HTML for the brief body (accordions via `<details>`, callouts, comparison tables, etc.).
- Give Gemini a concise design-system cheatsheet in the prompt so briefs don't drift visually across days, and validate that any tweet IDs it cites actually exist in that run's fetched data.

### 3. Embeds, SSG & RSS
- Avoid relying on X's official `widgets.js` / `syndication` embeds (they frequently 429 or break under tracking protection). Instead, let Gemini cite tweets with a simple placeholder like `<tweet-card id="..."></tweet-card>` and have your minimal custom SSG pre-render them from the fetched JSON:
  - **On the web:** Rich, dark-mode-friendly cards with `pbs.twimg.com` media (`referrerpolicy="no-referrer"`), video, quote tweets, and direct links.
  - **In `feed.xml` (RSS 2.0):** Convert those cards into clean, universally supported `<blockquote>` + media HTML so the brief reads great inside any RSS app.

### 4. Reader Interface (`/reader`)
- Maintain a rolling JSON cache of the last few days of fetched tweets across all tracked accounts.
- Build a fast, client-side reader page that loads this JSON and lets me filter by account, search keywords, toggle reposts/media, and track read state in `localStorage`. 
- Aesthetic for the SSG and Reader: flat, monochrome engineering and academic monograph style, and dark mode only. Use the Geist family of fonts (sans/mono/serif/pixel).

---

## GitHub Repo, Actions & Pages Setup (via `gh` CLI)
Once the pipeline works locally:
1. Initialize the git repo and create a GitHub repository using `gh repo create`.
2. Enable **GitHub Pages** (either via `actions/deploy-pages` or branch/docs deployment).
3. Configure the `GEMINI_API_KEY` repository secret via `gh secret set` (ask me for the key when you're ready).
4. Set up a GitHub Actions workflow with:
   - An off-minute `schedule` cron (e.g., `17 3 * * *` for morning UAE time) + `workflow_dispatch` for manual runs.
   - Proper git commit-back for `state.json`, archived briefs, and the rolling reader cache, followed by Pages deployment.
1. Trigger a live test run via `gh workflow run` and verify that both the GitHub Pages site (briefs + `/reader`) and `feed.xml` are live and valid. Feel free to test the interface via the browser tool as well.

## Accounts to Track
Should be easily reconfigurable. If needed, test with only a subset while building the project.
* `https://fxtwitter.com/teortaxesTex/feed.xml`
* `https://fxtwitter.com/SemiAnalysis_/feed.xml`
* `https://fxtwitter.com/lithos_graphein/feed.xml`
* `https://fxtwitter.com/Presidentlin/feed.xml`
* `https://fxtwitter.com/AndrewCurran_/feed.xml`
* `https://fxtwitter.com/tphuang/feed.xml`
* `https://fxtwitter.com/jukan05/feed.xml`
* `https://fxtwitter.com/zephyr_z9/feed.xml`
* `https://fxtwitter.com/ns123abc/feed.xml`
* `https://fxtwitter.com/synthwavedd/feed.xml`
* `https://fxtwitter.com/eliebakouch/feed.xml`
* `https://fxtwitter.com/kalomaze/feed.xml`
* `https://fxtwitter.com/xeophon/feed.xml`
* `https://fxtwitter.com/willcb/feed.xml`
* `https://fxtwitter.com/doomslide/feed.xml`
* `https://fxtwitter.com/badlogicgames/feed.xml`
* `https://fxtwitter.com/jwt0625/feed.xml`
* `https://fxtwitter.com/Lentils80/feed.xml`
* `https://fxtwitter.com/dnystedt/feed.xml`

[Note: these are the URLs for the RSS feeds; you should use the API instead.]