import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './fetch.mjs';
import { replaceTweetCards } from './render-card.mjs';
import { ROOT_DIR, ensureDir, escapeHtml, escapeXml, readJson, withBase } from './utils.mjs';

const PUBLIC_DIR = path.join(ROOT_DIR, 'src', 'public');

export function loadAllBriefs(briefsDir = PATHS.briefsDir) {
  if (!fs.existsSync(briefsDir)) return [];
  const files = fs
    .readdirSync(briefsDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse();

  return files.map((file) => readJson(path.join(briefsDir, file))).filter(Boolean);
}

function renderLayout({ title, activeNav, basePath, siteUrl, contentHtml, description = '' }) {
  const feedUrl = withBase(basePath, 'feed.xml');
  const cssUrl = withBase(basePath, 'assets/style.css');
  const homeUrl = withBase(basePath, '');
  const archiveUrl = withBase(basePath, 'archive/');
  const readerUrl = withBase(basePath, 'reader/');
  const settingsUrl = withBase(basePath, 'settings/');

  const canonicalFeed = siteUrl ? `${siteUrl.replace(/\/+$/, '')}/feed.xml` : feedUrl;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — X Monograph</title>
  ${description ? `<meta name="description" content="${escapeHtml(description)}">` : ''}
  <meta name="color-scheme" content="dark">
  <link rel="alternate" type="application/rss+xml" title="X Monograph Daily Brief RSS" href="${escapeHtml(canonicalFeed)}">
  <link rel="stylesheet" href="${escapeHtml(cssUrl)}">
</head>
<body>
  <header class="site-header">
    <div class="site-header-inner">
      <a class="brand" href="${escapeHtml(homeUrl)}">
        <span class="brand-mark">MONOGRAPH</span>
        <span class="brand-sub">X SIGNAL BRIEF &amp; READER</span>
      </a>
      <nav class="site-nav" aria-label="Primary">
        <a class="nav-link ${activeNav === 'brief' ? 'active' : ''}" href="${escapeHtml(homeUrl)}">BRIEF</a>
        <a class="nav-link ${activeNav === 'archive' ? 'active' : ''}" href="${escapeHtml(archiveUrl)}">ARCHIVE</a>
        <a class="nav-link ${activeNav === 'reader' ? 'active' : ''}" href="${escapeHtml(readerUrl)}">READER</a>
        <a class="nav-link ${activeNav === 'settings' ? 'active' : ''}" href="${escapeHtml(settingsUrl)}">SETTINGS</a>
        <a class="nav-link" href="${escapeHtml(feedUrl)}">RSS</a>
      </nav>
    </div>
  </header>
  <main class="page-shell">
    ${contentHtml}
  </main>
  <footer class="site-footer">
    MONOGRAPH // ZERO-COST SERVERLESS X AGGREGATOR · GENERATED STATICALLY
  </footer>
</body>
</html>
`;
}

function renderArchiveRail(briefs, currentSlug, basePath) {
  const archiveUrl = withBase(basePath, 'archive/');
  if (briefs.length === 0) {
    return `<aside class="rail">
      <h2 class="rail-title">ARCHIVE INDEX</h2>
      <p style="font-size:0.82rem;color:var(--text-3);margin:0;">No briefs published yet.</p>
    </aside>`;
  }

  const items = briefs
    .slice(0, 15)
    .map((b) => {
      const href = withBase(basePath, `briefs/${b.slug}/`);
      const isCurrent = b.slug === currentSlug;
      return `<li class="rail-item ${isCurrent ? 'current' : ''}">
        <a class="rail-link" href="${escapeHtml(href)}">
          <span class="rail-date">${escapeHtml(b.slug)} · ${b.stats?.source_tweets || 0} POSTS</span>
          <span class="rail-headline">${escapeHtml(b.title)}</span>
        </a>
      </li>`;
    })
    .join('');

  return `<aside class="rail">
    <h2 class="rail-title">RECENT ISSUES</h2>
    <ul class="rail-list">${items}</ul>
    <div style="margin-top:0.85rem;padding-top:0.65rem;border-top:1px solid var(--border);">
      <a class="tweet-source-link" href="${escapeHtml(archiveUrl)}">FULL ARCHIVE (${briefs.length}) →</a>
    </div>
  </aside>`;
}

function renderBriefArticle(brief, fallbackTweetsMap) {
  const tweetsLookup = { ...(fallbackTweetsMap || {}), ...(brief.tweets || {}) };
  const renderedBody = replaceTweetCards(brief.bodyHtml, tweetsLookup, 'web');

  const tagsHtml = (brief.tags || [])
    .map((t) => `<span class="tag-pill">${escapeHtml(t)}</span>`)
    .join('');

  const tldrHtml =
    Array.isArray(brief.tldr) && brief.tldr.length > 0
      ? `<section class="tldr-box" aria-label="TL;DR">
          <h2 class="tldr-heading">TL;DR // EXECUTIVE SUMMARY</h2>
          <ul class="tldr-list">${brief.tldr.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
        </section>`
      : '';

  const genDate = (brief.generated_at || '').replace('T', ' ').slice(0, 16) + ' UTC';
  const sourceCount = brief.stats?.source_tweets ?? Object.keys(tweetsLookup).length;

  return `<article class="monograph-main">
    <div class="issue-meta">
      <span class="issue-num">ISSUE ${escapeHtml(brief.slug)}</span>
      <span>PUBLISHED ${escapeHtml(genDate)}</span>
      <span>${sourceCount} SOURCE POSTS</span>
      <span>MODEL ${escapeHtml(brief.model || 'gemini-4-hydrogen')}</span>
    </div>
    <h1 class="monograph-title">${escapeHtml(brief.title)}</h1>
    ${brief.subtitle ? `<p class="monograph-subtitle">${escapeHtml(brief.subtitle)}</p>` : ''}
    ${tagsHtml ? `<div class="tag-row">${tagsHtml}</div>` : ''}
    ${tldrHtml}
    <div class="brief-body">
      ${renderedBody}
    </div>
  </article>`;
}

function renderArchivePage(briefs, basePath) {
  const entries = briefs
    .map((b) => {
      const href = withBase(basePath, `briefs/${b.slug}/`);
      const tags = (b.tags || []).map((t) => `<span class="tag-pill">${escapeHtml(t)}</span>`).join('');
      return `<li class="archive-entry">
        <div class="archive-entry-meta">${escapeHtml(b.slug)} · ${b.stats?.source_tweets || 0} POSTS · ${(b.citedIds || []).length} CITATIONS</div>
        <h2 class="archive-entry-title"><a href="${escapeHtml(href)}">${escapeHtml(b.title)}</a></h2>
        ${b.subtitle ? `<p style="color:var(--text-2);margin:0 0 0.65rem;">${escapeHtml(b.subtitle)}</p>` : ''}
        ${tags ? `<div class="tag-row" style="margin-bottom:0;">${tags}</div>` : ''}
      </li>`;
    })
    .join('');

  return `<div class="monograph-main">
    <div class="issue-meta">
      <span class="issue-num">ARCHIVE</span>
      <span>${briefs.length} PUBLISHED MONOGRAPHS</span>
    </div>
    <h1 class="monograph-title">Published Briefs</h1>
    ${
      briefs.length > 0
        ? `<ul class="archive-list">${entries}</ul>`
        : `<div class="empty-state">No briefs have been generated yet. Visit <a href="${escapeHtml(withBase(basePath, 'reader/'))}">Reader</a> to browse raw posts.</div>`
    }
  </div>`;
}

function renderReaderPage(basePath, readerCache) {
  const dataUrl = withBase(basePath, 'data/tweets.json');
  const scriptUrl = withBase(basePath, 'assets/reader.js');
  const count = readerCache?.count || 0;

  return `<div class="issue-meta" style="margin-bottom:1.25rem;">
    <span class="issue-num">READER // RAW STREAM</span>
    <span>ROLLING ${readerCache?.retention_days || 7}-DAY CACHE (${count} POSTS)</span>
  </div>
  <div class="reader-layout">
    <aside class="reader-sidebar">
      <h2 class="rail-title">TRACKED ACCOUNTS</h2>
      <div id="account-list" class="account-list"></div>
    </aside>
    <section aria-label="Tweet stream">
      <div class="reader-toolbar">
        <div class="reader-search-row">
          <input id="reader-search" class="reader-input" type="search" placeholder="Filter by keyword, @handle, or quoted text (press /)" autocomplete="off">
        </div>
        <div class="reader-controls">
          <div class="filter-group">
            <button type="button" id="toggle-reposts" class="toggle-btn">HIDE REPOSTS</button>
            <button type="button" id="toggle-media" class="toggle-btn">MEDIA ONLY</button>
            <button type="button" id="toggle-unread" class="toggle-btn">UNREAD ONLY</button>
            <button type="button" id="toggle-sort" class="toggle-btn">SORT: NEWEST</button>
          </div>
          <div class="filter-group">
            <button type="button" id="mark-visible-read" class="btn-ghost">MARK VISIBLE READ</button>
            <button type="button" id="reset-read-state" class="btn-ghost">RESET READ</button>
          </div>
        </div>
      </div>
      <div id="reader-status" class="reader-status-bar">Loading cached posts...</div>
      <div id="reader-feed"></div>
    </section>
  </div>
  <script>window.__READER_DATA_URL__ = ${JSON.stringify(dataUrl)};</script>
  <script src="${escapeHtml(scriptUrl)}" defer></script>`;
}

function renderSettingsPage({ accounts, runStatus, readerCache, basePath }) {
  const latest = runStatus?.latest || null;
  const history = Array.isArray(runStatus?.history) ? runStatus.history.slice(0, 12) : [];
  const statusLabel = latest ? `${latest.status || 'unknown'} · ${latest.stage || 'run'}` : 'NO RUN DATA YET';
  const accountsHtml = accounts.length
    ? accounts.map((account) => `<li>@${escapeHtml(account)}</li>`).join('')
    : '<li>No tracked accounts configured.</li>';
  const historyHtml = history.length
    ? history
        .map((entry) => {
          const coverage = entry.accounts_total ? `${entry.accounts_ok ?? 0}/${entry.accounts_total} accounts` : '—';
          const posts = Number.isFinite(entry.source_posts) ? `${entry.source_posts} posts` : '—';
          const detail = entry.error || entry.note || entry.model || entry.slug || '';
          return `<tr><td>${escapeHtml((entry.at || '').replace('T', ' ').slice(0, 19))} UTC</td><td>${escapeHtml(entry.stage || '—')}</td><td>${escapeHtml(entry.status || '—')}</td><td>${escapeHtml(coverage)}</td><td>${escapeHtml(posts)}</td><td>${escapeHtml(detail)}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="6">No recorded runs yet.</td></tr>';

  return `<div class="monograph-main settings-page">
    <div class="issue-meta"><span class="issue-num">SETTINGS // OPERATIONS</span><span>STATIC DEPLOYMENT STATUS</span></div>
    <h1 class="monograph-title">Pipeline settings</h1>
    <p class="monograph-subtitle">Read-only visibility for the GitHub Actions pipeline. The live site has no server-side credentials, so it cannot safely write repository settings.</p>
    <section class="settings-grid">
      <div class="settings-card"><p class="settings-label">LATEST EVENT</p><p class="settings-value">${escapeHtml(statusLabel)}</p><p>${escapeHtml(latest?.at || 'Not available')}</p></div>
      <div class="settings-card"><p class="settings-label">READER CACHE</p><p class="settings-value">${readerCache?.count || 0} POSTS</p><p>Rolling ${readerCache?.retention_days || 7}-day window</p></div>
      <div class="settings-card"><p class="settings-label">SOURCE REQUIREMENT</p><p class="settings-value">${accounts.length}/${accounts.length} ACCOUNTS</p><p>Brief generation waits for the configured account set.</p></div>
    </section>
    <section class="settings-section"><h2>Run history</h2><div class="settings-table-wrap"><table><thead><tr><th>Time</th><th>Stage</th><th>Status</th><th>Coverage</th><th>Posts</th><th>Detail</th></tr></thead><tbody>${historyHtml}</tbody></table></div></section>
    <section class="settings-section"><h2>Tracked accounts (${accounts.length})</h2><ul class="settings-account-list">${accountsHtml}</ul></section>
    <section class="settings-section"><h2>How to change configuration</h2><p>Update <code>accounts.json</code> to change the source list. Primary and fallback models can be selected when manually dispatching the GitHub Action. The site publishes the resulting configuration and per-run outcomes here, but intentionally cannot edit them from an unauthenticated static page.</p><p><a href="${escapeHtml(withBase(basePath, 'data/settings.json'))}">Download current settings data →</a></p></section>
  </div>`;
}

export function buildRssFeed(briefs, fallbackTweetsMap, { siteUrl, basePath }) {
  const resolvedRoot = siteUrl
    ? siteUrl.replace(/\/+$/, '')
    : 'https://example.github.io';
  const basePrefix = normalizeSiteBaseForFeed(resolvedRoot, basePath);
  const feedSelfUrl = `${basePrefix}/feed.xml`;
  const lastBuild = briefs[0]?.generated_at
    ? new Date(briefs[0].generated_at).toUTCString()
    : new Date().toUTCString();

  const itemsXml = briefs
    .slice(0, 20)
    .map((b) => {
      const link = `${basePrefix}/briefs/${b.slug}/`;
      const pubDate = new Date(b.generated_at || b.date).toUTCString();
      const tweetsLookup = { ...(fallbackTweetsMap || {}), ...(b.tweets || {}) };
      const rssBody = replaceTweetCards(b.bodyHtml, tweetsLookup, 'rss');
      const tldrBlock =
        Array.isArray(b.tldr) && b.tldr.length > 0
          ? `<p><strong>TL;DR</strong></p><ul>${b.tldr.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul><hr />`
          : '';
      const subtitleBlock = b.subtitle ? `<p><em>${escapeHtml(b.subtitle)}</em></p>` : '';
      const fullHtml = `${subtitleBlock}${tldrBlock}${rssBody}`;
      const plainSummary = (b.tldr || []).join(' · ') || b.subtitle || b.title;
      const categories = (b.tags || []).map((t) => `      <category>${escapeXml(t)}</category>`).join('\n');

      return `    <item>
      <title>${escapeXml(b.title)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <description>${escapeXml(plainSummary)}</description>
${categories ? categories + '\n' : ''}      <content:encoded><![CDATA[${fullHtml.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></content:encoded>
    </item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>X Monograph — Daily Brief</title>
    <link>${escapeXml(basePrefix + '/')}</link>
    <atom:link href="${escapeXml(feedSelfUrl)}" rel="self" type="application/rss+xml" />
    <description>Synthesized daily engineering and research briefs from tracked X accounts.</description>
    <language>en-us</language>
    <lastBuildDate>${escapeXml(lastBuild)}</lastBuildDate>
${itemsXml}
  </channel>
</rss>
`;
}

function normalizeSiteBaseForFeed(siteOrigin, basePath) {
  const cleanOrigin = siteOrigin.replace(/\/+$/, '');
  const bp = basePath && basePath !== '/' ? '/' + basePath.replace(/^\/+|\/+$/g, '') : '';
  if (bp && cleanOrigin.endsWith(bp)) return cleanOrigin;
  return cleanOrigin + bp;
}

export function runBuild({
  briefsDir = PATHS.briefsDir,
  readerCachePath = PATHS.readerCache,
  distDir = PATHS.distDir,
  basePath = process.env.SITE_BASE_PATH || '/',
  siteUrl = process.env.SITE_URL || '',
} = {}) {
  const briefs = loadAllBriefs(briefsDir);
  const readerCache = readJson(readerCachePath, { updated_at: null, retention_days: 7, count: 0, tweets: [] });
  const accountsConfig = readJson(PATHS.accounts, { accounts: [] });
  const accounts = Array.isArray(accountsConfig.accounts) ? accountsConfig.accounts : [];
  const runStatus = readJson(PATHS.runStatus, { history: [] });
  const fallbackTweetsMap = Object.fromEntries((readerCache.tweets || []).map((t) => [String(t.id), t]));

  fs.rmSync(distDir, { recursive: true, force: true });
  ensureDir(distDir);
  ensureDir(path.join(distDir, 'assets'));
  ensureDir(path.join(distDir, 'data'));
  ensureDir(path.join(distDir, 'archive'));
  ensureDir(path.join(distDir, 'reader'));
  ensureDir(path.join(distDir, 'briefs'));

  // Copy static assets & rolling reader JSON cache
  fs.copyFileSync(path.join(PUBLIC_DIR, 'style.css'), path.join(distDir, 'assets', 'style.css'));
  fs.copyFileSync(path.join(PUBLIC_DIR, 'reader.js'), path.join(distDir, 'assets', 'reader.js'));
  fs.writeFileSync(path.join(distDir, 'data', 'tweets.json'), JSON.stringify(readerCache) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(distDir, 'data', 'settings.json'),
    JSON.stringify({ generated_at: new Date().toISOString(), accounts, run_status: runStatus }) + '\n',
    'utf8'
  );
  fs.writeFileSync(path.join(distDir, '.nojekyll'), '', 'utf8');

  // 1. Index page (latest brief or cold-start welcome)
  const latestBrief = briefs[0] || null;
  const indexContent = latestBrief
    ? `<div class="monograph-grid">
        ${renderBriefArticle(latestBrief, fallbackTweetsMap)}
        ${renderArchiveRail(briefs, latestBrief.slug, basePath)}
      </div>`
    : `<div class="monograph-grid">
        <div class="monograph-main">
          <div class="issue-meta"><span class="issue-num">READY</span><span>NO BRIEFS GENERATED YET</span></div>
          <h1 class="monograph-title">X Monograph</h1>
          <p class="monograph-subtitle">No daily brief has been synthesized yet. Once tweets are fetched and Gemini synthesis runs, the latest issue will appear here.</p>
          <p><a href="${escapeHtml(withBase(basePath, 'reader/'))}">Open the raw Reader stream →</a></p>
        </div>
        ${renderArchiveRail(briefs, null, basePath)}
      </div>`;

  fs.writeFileSync(
    path.join(distDir, 'index.html'),
    renderLayout({
      title: latestBrief ? latestBrief.title : 'Latest Brief',
      activeNav: 'brief',
      basePath,
      siteUrl,
      contentHtml: indexContent,
      description: latestBrief?.subtitle || 'Daily synthesized engineering & research brief from tracked X accounts.',
    }),
    'utf8'
  );

  // 2. Individual brief permalink pages
  for (const brief of briefs) {
    const briefOutDir = path.join(distDir, 'briefs', brief.slug);
    ensureDir(briefOutDir);
    const contentHtml = `<div class="monograph-grid">
      ${renderBriefArticle(brief, fallbackTweetsMap)}
      ${renderArchiveRail(briefs, brief.slug, basePath)}
    </div>`;
    fs.writeFileSync(
      path.join(briefOutDir, 'index.html'),
      renderLayout({
        title: brief.title,
        activeNav: 'brief',
        basePath,
        siteUrl,
        contentHtml,
        description: brief.subtitle || brief.title,
      }),
      'utf8'
    );
  }

  // 3. Archive index page
  fs.writeFileSync(
    path.join(distDir, 'archive', 'index.html'),
    renderLayout({
      title: 'Archive',
      activeNav: 'archive',
      basePath,
      siteUrl,
      contentHtml: renderArchivePage(briefs, basePath),
      description: 'Chronological archive of all generated X Monograph daily briefs.',
    }),
    'utf8'
  );

  // 4. Reader page
  fs.writeFileSync(
    path.join(distDir, 'reader', 'index.html'),
    renderLayout({
      title: 'Reader',
      activeNav: 'reader',
      basePath,
      siteUrl,
      contentHtml: renderReaderPage(basePath, readerCache),
      description: 'Filter, search, and read raw tweets from tracked X accounts.',
    }),
    'utf8'
  );

  // 5. Operations/settings page (static diagnostics; config changes remain repo-controlled).
  ensureDir(path.join(distDir, 'settings'));
  fs.writeFileSync(
    path.join(distDir, 'settings', 'index.html'),
    renderLayout({
      title: 'Settings',
      activeNav: 'settings',
      basePath,
      siteUrl,
      contentHtml: renderSettingsPage({ accounts, runStatus, readerCache, basePath }),
      description: 'Pipeline configuration and GitHub Actions run diagnostics.',
    }),
    'utf8'
  );

  // 6. RSS 2.0 feed.xml
  const rssXml = buildRssFeed(briefs, fallbackTweetsMap, { siteUrl, basePath });
  fs.writeFileSync(path.join(distDir, 'feed.xml'), rssXml, 'utf8');

  console.log(`[build] Built ${briefs.length} briefs, reader (${readerCache.count} tweets), and feed.xml -> ${distDir}`);
  return { briefsCount: briefs.length, readerCount: readerCache.count, distDir };
}
