(() => {
  const STORAGE_KEY = 'monograph_reader_read_ids_v1';
  const DATA_URL = window.__READER_DATA_URL__ || '../data/tweets.json';

  const els = {
    accountList: document.getElementById('account-list'),
    feed: document.getElementById('reader-feed'),
    search: document.getElementById('reader-search'),
    statusBar: document.getElementById('reader-status'),
    btnReposts: document.getElementById('toggle-reposts'),
    btnMedia: document.getElementById('toggle-media'),
    btnUnread: document.getElementById('toggle-unread'),
    btnSort: document.getElementById('toggle-sort'),
    btnMarkVisible: document.getElementById('mark-visible-read'),
    btnResetRead: document.getElementById('reset-read-state'),
  };

  const state = {
    tweets: [],
    updatedAt: null,
    selectedAccount: 'ALL',
    query: '',
    hideReposts: false,
    mediaOnly: false,
    unreadOnly: false,
    sortBy: 'newest', // 'newest' | 'likes'
    readIds: new Set(loadReadIds()),
    activeIndex: -1,
    filtered: [],
  };

  function loadReadIds() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }

  function saveReadIds() {
    try {
      // Bound stored read IDs so localStorage stays lean.
      const arr = Array.from(state.readIds).slice(-5000);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(arr));
    } catch {
      // Ignore storage quota errors.
    }
  }

  function esc(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNum(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return (num / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (num >= 1_000) return (num / 1_000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(num);
  }

  function formatTime(ts) {
    if (!ts) return '';
    return new Date(ts * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }

  function linkify(text) {
    const escaped = esc(text || '');
    return escaped
      .replace(/https?:\/\/[^\s&lt;&gt;()]+/g, (url) => {
        const clean = url.replace(/[.,;:!?)]+$/, '');
        const trail = url.slice(clean.length);
        return `<a href="${clean}" target="_blank" rel="noopener noreferrer">${clean}</a>${trail}`;
      })
      .replace(/\n/g, '<br>');
  }

  function renderMedia(media) {
    if (!Array.isArray(media) || media.length === 0) return '';
    const cls = media.length > 1 ? 'tweet-media-grid multi' : 'tweet-media-grid';
    const items = media
      .map((m) => {
        const u = esc(m.url);
        const p = esc(m.thumbnail_url || '');
        if (m.type === 'gif') {
          return `<figure class="tweet-media-item"><video class="tweet-media-video" src="${u}" ${p ? `poster="${p}"` : ''} autoplay loop muted playsinline preload="metadata"></video><figcaption class="tweet-media-badge">GIF</figcaption></figure>`;
        }
        if (m.type === 'video') {
          return `<figure class="tweet-media-item"><video class="tweet-media-video" src="${u}" ${p ? `poster="${p}"` : ''} controls playsinline preload="metadata"></video></figure>`;
        }
        return `<a class="tweet-media-item" href="${u}" target="_blank" rel="noopener noreferrer"><img class="tweet-media-img" src="${u}" alt="Media" referrerpolicy="no-referrer" loading="lazy"></a>`;
      })
      .join('');
    return `<div class="${cls}">${items}</div>`;
  }

  function renderQuote(q) {
    if (!q) return '';
    return `<div class="tweet-quote">
      <div class="tweet-quote-header">
        <span class="tweet-quote-name">${esc(q.author?.name || q.author?.screen_name)}</span>
        <span class="tweet-quote-handle">@${esc(q.author?.screen_name)}</span>
        <a class="tweet-quote-link" href="${esc(q.url)}" target="_blank" rel="noopener noreferrer">↗</a>
      </div>
      <div class="tweet-quote-text">${linkify(q.text)}</div>
      ${renderMedia(q.media)}
    </div>`;
  }

  function renderCard(t, idx) {
    const isRead = state.readIds.has(String(t.id));
    const isActive = idx === state.activeIndex;
    const classes = ['tweet-card', isRead ? 'is-read' : 'is-unread', isActive ? 'is-active' : '']
      .filter(Boolean)
      .join(' ');
    const avatar = t.author?.avatar_url
      ? `<img class="tweet-avatar" src="${esc(t.author.avatar_url)}" alt="" referrerpolicy="no-referrer" loading="lazy">`
      : `<span class="tweet-avatar tweet-avatar-fallback">${esc((t.author?.screen_name || '?')[0].toUpperCase())}</span>`;
    const repostBanner = t.reposted_by
      ? `<div class="tweet-meta-banner">↻ Reposted by @${esc(t.reposted_by.screen_name)}</div>`
      : '';
    const replyBanner = t.replying_to?.screen_name
      ? `<div class="tweet-meta-banner">↳ Replying to @${esc(t.replying_to.screen_name)}</div>`
      : '';
    const m = t.metrics || {};

    return `<article class="${classes}" data-id="${esc(t.id)}" data-idx="${idx}">
      ${repostBanner}${replyBanner}
      <header class="tweet-header">
        <div class="tweet-author">
          ${avatar}
          <div class="tweet-author-meta">
            <span class="tweet-name">${esc(t.author?.name || t.author?.screen_name)}</span>
            <span class="tweet-handle">@${esc(t.author?.screen_name)}</span>
          </div>
        </div>
        <a class="tweet-time" href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">${esc(formatTime(t.created_timestamp))}</a>
      </header>
      <div class="tweet-text">${linkify(t.text)}</div>
      ${renderMedia(t.media)}
      ${renderQuote(t.quote)}
      <footer class="tweet-footer">
        <div class="tweet-metrics">
          <span>REP ${formatNum(m.replies)}</span>
          <span>RT ${formatNum(m.reposts)}</span>
          <span>LIK ${formatNum(m.likes)}</span>
          <span>VW ${formatNum(m.views)}</span>
        </div>
        <div class="tweet-actions">
          <button type="button" class="btn-ghost" data-action="toggle-read" data-id="${esc(t.id)}">${isRead ? 'MARK UNREAD' : 'MARK READ'}</button>
          <a class="tweet-source-link" href="${esc(t.url)}" target="_blank" rel="noopener noreferrer" data-action="open-x" data-id="${esc(t.id)}">X ↗</a>
        </div>
      </footer>
    </article>`;
  }

  function renderAccountSidebar() {
    const counts = new Map();
    const unreadCounts = new Map();

    for (const t of state.tweets) {
      const owners = Array.isArray(t.tracked_accounts) && t.tracked_accounts.length
        ? t.tracked_accounts
        : [t.tracked_account];
      const isRead = state.readIds.has(String(t.id));
      for (const acc of owners) {
        if (!acc) continue;
        counts.set(acc, (counts.get(acc) || 0) + 1);
        if (!isRead) unreadCounts.set(acc, (unreadCounts.get(acc) || 0) + 1);
      }
    }

    const totalUnread = state.tweets.filter((t) => !state.readIds.has(String(t.id))).length;
    const accounts = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b));

    const buttons = [
      `<button type="button" class="account-btn ${state.selectedAccount === 'ALL' ? 'active' : ''}" data-account="ALL">
        <span>ALL ACCOUNTS</span>
        <span class="account-counts">${totalUnread}/${state.tweets.length}</span>
      </button>`,
      ...accounts.map((acc) => {
        const u = unreadCounts.get(acc) || 0;
        const c = counts.get(acc) || 0;
        return `<button type="button" class="account-btn ${state.selectedAccount === acc ? 'active' : ''}" data-account="${esc(acc)}">
          <span>@${esc(acc)}</span>
          <span class="account-counts">${u}/${c}</span>
        </button>`;
      }),
    ];

    els.accountList.innerHTML = buttons.join('');
  }

  function applyFilters() {
    const q = state.query.trim().toLowerCase();
    let list = state.tweets.filter((t) => {
      if (state.selectedAccount !== 'ALL') {
        const owners = t.tracked_accounts || [t.tracked_account];
        if (!owners.includes(state.selectedAccount)) return false;
      }
      if (state.hideReposts && t.reposted_by) return false;
      if (state.mediaOnly && (!t.media || t.media.length === 0) && (!t.quote?.media || t.quote.media.length === 0)) {
        return false;
      }
      if (state.unreadOnly && state.readIds.has(String(t.id))) return false;
      if (q) {
        const haystack = [
          t.text,
          t.author?.screen_name,
          t.author?.name,
          t.reposted_by?.screen_name,
          t.quote?.text,
          t.quote?.author?.screen_name,
        ]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    if (state.sortBy === 'likes') {
      list = [...list].sort((a, b) => (b.metrics?.likes || 0) - (a.metrics?.likes || 0));
    } else {
      list = [...list].sort(
        (a, b) => (b.activity_timestamp || b.created_timestamp) - (a.activity_timestamp || a.created_timestamp)
      );
    }

    state.filtered = list;
    if (state.activeIndex >= list.length) state.activeIndex = list.length - 1;
  }

  function render() {
    applyFilters();
    renderAccountSidebar();

    els.btnReposts.classList.toggle('active', state.hideReposts);
    els.btnMedia.classList.toggle('active', state.mediaOnly);
    els.btnUnread.classList.toggle('active', state.unreadOnly);
    els.btnSort.textContent = state.sortBy === 'likes' ? 'SORT: LIKES' : 'SORT: NEWEST';

    const unreadVisible = state.filtered.filter((t) => !state.readIds.has(String(t.id))).length;
    const syncLabel = state.updatedAt ? `CACHE SYNCED ${state.updatedAt.replace('T', ' ').slice(0, 16)} UTC` : 'NO CACHE';
    els.statusBar.textContent = `SHOWING ${state.filtered.length} OF ${state.tweets.length} POSTS · ${unreadVisible} UNREAD · ${syncLabel} · KEYS: J/K NAV · M READ · / SEARCH`;

    if (state.filtered.length === 0) {
      els.feed.innerHTML = `<div class="empty-state">No posts match current filters.</div>`;
      return;
    }

    els.feed.innerHTML = state.filtered.map((t, i) => renderCard(t, i)).join('');
  }

  function toggleRead(id, forceRead = null) {
    const key = String(id);
    const next = forceRead !== null ? forceRead : !state.readIds.has(key);
    if (next) state.readIds.add(key);
    else state.readIds.delete(key);
    saveReadIds();
    render();
  }

  els.accountList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-account]');
    if (!btn) return;
    state.selectedAccount = btn.getAttribute('data-account');
    state.activeIndex = -1;
    render();
  });

  els.feed.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="toggle-read"]');
    if (btn) {
      toggleRead(btn.getAttribute('data-id'));
      return;
    }
    const openLink = e.target.closest('[data-action="open-x"]');
    if (openLink) {
      toggleRead(openLink.getAttribute('data-id'), true);
      return;
    }
    const card = e.target.closest('.tweet-card');
    if (card && !e.target.closest('a, button, video')) {
      const idx = Number(card.getAttribute('data-idx'));
      if (!Number.isNaN(idx)) {
        state.activeIndex = idx;
        render();
      }
    }
  });

  els.search.addEventListener('input', (e) => {
    state.query = e.target.value;
    state.activeIndex = -1;
    render();
  });

  els.btnReposts.addEventListener('click', () => {
    state.hideReposts = !state.hideReposts;
    render();
  });

  els.btnMedia.addEventListener('click', () => {
    state.mediaOnly = !state.mediaOnly;
    render();
  });

  els.btnUnread.addEventListener('click', () => {
    state.unreadOnly = !state.unreadOnly;
    render();
  });

  els.btnSort.addEventListener('click', () => {
    state.sortBy = state.sortBy === 'newest' ? 'likes' : 'newest';
    render();
  });

  els.btnMarkVisible.addEventListener('click', () => {
    for (const t of state.filtered) {
      state.readIds.add(String(t.id));
    }
    saveReadIds();
    render();
  });

  els.btnResetRead.addEventListener('click', () => {
    state.readIds.clear();
    saveReadIds();
    render();
  });

  document.addEventListener('keydown', (e) => {
    if (document.activeElement === els.search) {
      if (e.key === 'Escape') els.search.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === '/') {
      e.preventDefault();
      els.search.focus();
    } else if (e.key === 'j' && state.filtered.length > 0) {
      state.activeIndex = Math.min(state.filtered.length - 1, state.activeIndex + 1);
      render();
      els.feed.querySelector(`[data-idx="${state.activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'k' && state.filtered.length > 0) {
      state.activeIndex = Math.max(0, state.activeIndex - 1);
      render();
      els.feed.querySelector(`[data-idx="${state.activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'm' && state.activeIndex >= 0 && state.filtered[state.activeIndex]) {
      toggleRead(state.filtered[state.activeIndex].id);
    } else if (e.key === 'o' && state.activeIndex >= 0 && state.filtered[state.activeIndex]) {
      const target = state.filtered[state.activeIndex];
      toggleRead(target.id, true);
      window.open(target.url, '_blank', 'noopener,noreferrer');
    }
  });

  async function init() {
    try {
      const res = await fetch(DATA_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.tweets = Array.isArray(data.tweets) ? data.tweets : [];
      state.updatedAt = data.updated_at || null;
      render();
    } catch (err) {
      els.feed.innerHTML = `<div class="empty-state">Failed to load tweets cache (${esc(err.message)}). Run fetch first.</div>`;
    }
  }

  init();
})();
