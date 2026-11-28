import { escapeHtml, formatNumber, formatUtcDate, linkifyTweetText } from './utils.mjs';

function renderMediaWeb(mediaList) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) return '';
  const gridClass = mediaList.length > 1 ? 'tweet-media-grid multi' : 'tweet-media-grid';
  const items = mediaList
    .map((m) => {
      const safeUrl = escapeHtml(m.url);
      const safeThumb = escapeHtml(m.thumbnail_url || '');
      if (m.type === 'gif') {
        return `<figure class="tweet-media-item"><video class="tweet-media-video" src="${safeUrl}" ${safeThumb ? `poster="${safeThumb}"` : ''} autoplay loop muted playsinline preload="metadata"></video><figcaption class="tweet-media-badge">GIF</figcaption></figure>`;
      }
      if (m.type === 'video') {
        return `<figure class="tweet-media-item"><video class="tweet-media-video" src="${safeUrl}" ${safeThumb ? `poster="${safeThumb}"` : ''} controls playsinline preload="metadata"></video></figure>`;
      }
      return `<a class="tweet-media-item" href="${safeUrl}" target="_blank" rel="noopener noreferrer"><img class="tweet-media-img" src="${safeUrl}" alt="Attached media" referrerpolicy="no-referrer" loading="lazy"></a>`;
    })
    .join('');
  return `<div class="${gridClass}">${items}</div>`;
}

function renderQuoteWeb(quote) {
  if (!quote) return '';
  const authorName = escapeHtml(quote.author?.name || quote.author?.screen_name || 'Unknown');
  const screenName = escapeHtml(quote.author?.screen_name || '');
  const quoteUrl = escapeHtml(quote.url || '#');
  return `<div class="tweet-quote">
  <div class="tweet-quote-header">
    <span class="tweet-quote-name">${authorName}</span>
    <span class="tweet-quote-handle">@${screenName}</span>
    <a class="tweet-quote-link" href="${quoteUrl}" target="_blank" rel="noopener noreferrer">↗</a>
  </div>
  <div class="tweet-quote-text">${linkifyTweetText(quote.text)}</div>
  ${renderMediaWeb(quote.media)}
</div>`;
}

export function renderTweetCardWeb(tweet) {
  if (!tweet) return '';
  const id = escapeHtml(tweet.id);
  const url = escapeHtml(tweet.url || '#');
  const name = escapeHtml(tweet.author?.name || tweet.author?.screen_name || 'Unknown');
  const handle = escapeHtml(tweet.author?.screen_name || '');
  const avatarUrl = tweet.author?.avatar_url ? escapeHtml(tweet.author.avatar_url) : '';
  const dateLabel = escapeHtml(formatUtcDate(tweet.created_timestamp));

  const repostBar = tweet.reposted_by
    ? `<div class="tweet-meta-banner">↻ Reposted by @${escapeHtml(tweet.reposted_by.screen_name)}</div>`
    : '';
  const replyBar = tweet.replying_to?.screen_name
    ? `<div class="tweet-meta-banner">↳ Replying to @${escapeHtml(tweet.replying_to.screen_name)}</div>`
    : '';

  const avatarHtml = avatarUrl
    ? `<img class="tweet-avatar" src="${avatarUrl}" alt="" referrerpolicy="no-referrer" loading="lazy">`
    : `<span class="tweet-avatar tweet-avatar-fallback">${escapeHtml((handle[0] || '?').toUpperCase())}</span>`;

  const m = tweet.metrics || {};
  return `<article class="tweet-card" data-tweet-id="${id}">
  ${repostBar}${replyBar}
  <header class="tweet-header">
    <div class="tweet-author">
      ${avatarHtml}
      <div class="tweet-author-meta">
        <span class="tweet-name">${name}</span>
        <span class="tweet-handle">@${handle}</span>
      </div>
    </div>
    <a class="tweet-time" href="${url}" target="_blank" rel="noopener noreferrer">${dateLabel}</a>
  </header>
  <div class="tweet-text">${linkifyTweetText(tweet.text)}</div>
  ${renderMediaWeb(tweet.media)}
  ${renderQuoteWeb(tweet.quote)}
  <footer class="tweet-footer">
    <div class="tweet-metrics">
      <span>REP ${formatNumber(m.replies)}</span>
      <span>RT ${formatNumber(m.reposts)}</span>
      <span>LIK ${formatNumber(m.likes)}</span>
      <span>VW ${formatNumber(m.views)}</span>
    </div>
    <a class="tweet-source-link" href="${url}" target="_blank" rel="noopener noreferrer">X / STATUS ↗</a>
  </footer>
</article>`;
}

function renderMediaRss(mediaList) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) return '';
  return mediaList
    .map((m) => {
      const safeUrl = escapeHtml(m.url);
      if (m.type === 'video' || m.type === 'gif') {
        const poster = m.thumbnail_url ? `<br><img src="${escapeHtml(m.thumbnail_url)}" alt="Video thumbnail" />` : '';
        return `<p><a href="${safeUrl}">[${m.type === 'gif' ? 'GIF' : 'Video'}: open media]</a>${poster}</p>`;
      }
      return `<p><img src="${safeUrl}" alt="Tweet media" /></p>`;
    })
    .join('\n');
}

export function renderTweetCardRss(tweet) {
  if (!tweet) return '';
  const name = escapeHtml(tweet.author?.name || tweet.author?.screen_name || 'Unknown');
  const handle = escapeHtml(tweet.author?.screen_name || '');
  const dateLabel = escapeHtml(formatUtcDate(tweet.created_timestamp));
  const url = escapeHtml(tweet.url || '#');

  const repostLine = tweet.reposted_by
    ? `<p><em>Reposted by @${escapeHtml(tweet.reposted_by.screen_name)}</em></p>\n`
    : '';

  const quoteBlock = tweet.quote
    ? `<blockquote>
<p><strong>${escapeHtml(tweet.quote.author?.name || tweet.quote.author?.screen_name || '')}</strong> (@${escapeHtml(tweet.quote.author?.screen_name || '')})</p>
<p>${linkifyTweetText(tweet.quote.text)}</p>
${renderMediaRss(tweet.quote.media)}
</blockquote>`
    : '';

  return `<blockquote>
${repostLine}<p><strong>${name}</strong> (@${handle}) · <a href="${url}">${dateLabel}</a></p>
<p>${linkifyTweetText(tweet.text)}</p>
${renderMediaRss(tweet.media)}
${quoteBlock}
</blockquote>`;
}

export function replaceTweetCards(bodyHtml, tweetsMap, mode = 'web') {
  if (!bodyHtml) return '';
  const lookup = tweetsMap instanceof Map ? tweetsMap : new Map(Object.entries(tweetsMap || {}));
  const renderer = mode === 'rss' ? renderTweetCardRss : renderTweetCardWeb;
  const cardTagRe = /<tweet-card\b([^>]*?)(?:\/>|>\s*<\/tweet-card>)/gi;

  return String(bodyHtml).replace(cardTagRe, (_full, attrs) => {
    const idMatch = attrs.match(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const id = idMatch ? (idMatch[1] || idMatch[2] || idMatch[3] || '').trim() : '';
    const tweet = lookup.get(id);
    if (!tweet) return '';
    return renderer(tweet);
  });
}
