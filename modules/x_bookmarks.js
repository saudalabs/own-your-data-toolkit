(() => {
  'use strict';

  if (window.__X_BOOKMARKS_EXPORTER_LOADED__) return;
  window.__X_BOOKMARKS_EXPORTER_LOADED__ = true;

  const KOFI_URL = 'https://ko-fi.com/saudalabs';
  const STORAGE_KEYS = {
    btnHidden: 'x_bm_btn_hidden',
    kofiDismissed: 'x_bm_kofi_dismissed',
    cache: 'x_bm_local_cache_v1',
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function readPref(key) {
    try { return localStorage.getItem(key) === '1'; } catch (_) { return false; }
  }

  function writePref(key, value) {
    try {
      if (value) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch (_) {}
  }

  function normalizeSearch(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  function loadCachedBookmarks() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.cache);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.map((b, idx) => ({
        ...b,
        order: typeof b.order === 'number' ? b.order : idx,
        searchText: normalizeSearch(`${b.text || ''} ${b.authorName || ''} ${b.handle || ''} ${(b.links || []).join(' ')}`),
      }));
    } catch (_) {
      return [];
    }
  }

  function saveCachedBookmarks(list) {
    try {
      const slim = list.slice(0, 5000).map(({ searchText, ...rest }) => rest);
      localStorage.setItem(STORAGE_KEYS.cache, JSON.stringify(slim));
    } catch (_) {}
  }

  function clearCachedBookmarks() {
    try { localStorage.removeItem(STORAGE_KEYS.cache); } catch (_) {}
  }

  // Supports both classic /i/bookmarks AND X's unified /i/history (Saved Items / Bookmarks / Likes)
  function isBookmarksRoute() {
    return /^\/i\/(bookmarks|history)(\/|$)/i.test(location.pathname);
  }

  function formatNumber(n) {
    return (Number(n) || 0).toLocaleString('en-US');
  }

  function parseCompactCount(str) {
    if (!str) return 0;
    const raw = String(str).trim().replace(/\u00a0/g, ' ').toUpperCase();
    // Handle Portuguese "1 mil" / "2,3 mil" as well as English "1.2K" / "3M"
    const milMatch = raw.match(/([\d.,]+)\s*MIL/);
    if (milMatch) {
      const v = parseFloat(milMatch[1].replace(/\./g, '').replace(',', '.'));
      return Number.isNaN(v) ? 0 : Math.round(v * 1000);
    }
    const m = raw.replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/);
    if (!m) return 0;
    let val = parseFloat(m[1]);
    if (Number.isNaN(val)) return 0;
    if (m[2] === 'K') val *= 1000;
    else if (m[2] === 'M') val *= 1000000;
    else if (m[2] === 'B') val *= 1000000000;
    return Math.round(val);
  }

  function formatDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function formatIsoDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toISOString().slice(0, 10);
  }

  function csvCell(value) {
    const str = String(value ?? '');
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function downloadBlob(filename, contentStr, mimeType) {
    const blob = new Blob([contentStr], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // ---------- Resilient Live DOM Tweet Collector ----------
  function parseVisibleTweetsFromDom(existingMap, nextOrderRef) {
    const articles = document.querySelectorAll('article[data-testid="tweet"], article[role="article"]');
    let added = 0;

    articles.forEach((art) => {
      // Find canonical status URL (prefer link wrapping <time> or ending in /status/<id>)
      let statusLink = null;
      const timeEl = art.querySelector('time');
      if (timeEl && timeEl.parentElement && timeEl.parentElement.tagName === 'A') {
        const href = timeEl.parentElement.getAttribute('href') || '';
        if (/\/[^/]+\/status\/\d+/.test(href)) statusLink = timeEl.parentElement;
      }
      if (!statusLink) {
        statusLink = Array.from(art.querySelectorAll('a[href*="/status/"]')).find((a) =>
          /^\/[^/]+\/status\/\d+(\/|$)/.test(a.getAttribute('href') || '')
        );
      }
      if (!statusLink) return;

      const href = statusLink.getAttribute('href') || '';
      const m = href.match(/^\/([^/]+)\/status\/(\d+)/);
      if (!m) return;
      const handleRaw = m[1];
      const id = m[2];
      if (existingMap.has(id)) return;

      const userNameBlock = art.querySelector('[data-testid="User-Name"]');
      let authorName = handleRaw;
      if (userNameBlock) {
        const nameSpans = Array.from(userNameBlock.querySelectorAll('span'))
          .map((s) => (s.textContent || '').trim())
          .filter((t) => t && !t.startsWith('@') && t !== '·');
        if (nameSpans.length > 0) authorName = nameSpans[0];
      }

      const textEl = art.querySelector('[data-testid="tweetText"]');
      const text = textEl ? textEl.textContent.trim() : '';

      const iso = timeEl ? timeEl.getAttribute('datetime') : '';
      const ts = iso ? Date.parse(iso) || 0 : 0;

      const hasVideo = Boolean(art.querySelector('[data-testid="videoPlayer"], [data-testid="videoComponent"], video'));
      const photoImg = art.querySelector('[data-testid="tweetPhoto"] img');
      const cardLink = art.querySelector('[data-testid="card.wrapper"] a[href^="http"]');

      const links = [];
      if (textEl) {
        textEl.querySelectorAll('a[href^="http"]').forEach((a) => {
          const val = (a.textContent && /^https?:\/\//i.test(a.textContent.trim())) ? a.textContent.trim() : a.href;
          if (val && !links.includes(val)) links.push(val);
        });
      }
      if (cardLink && cardLink.href && !links.includes(cardLink.href)) {
        links.push(cardLink.href);
      }

      let mediaType = 'Text';
      let thumb = '';
      if (hasVideo) {
        mediaType = 'Video';
        const poster = art.querySelector('video');
        thumb = (poster && poster.getAttribute('poster')) || (photoImg && photoImg.src) || '';
      } else if (photoImg) {
        mediaType = 'Photo';
        thumb = photoImg.src || '';
      } else if (links.length > 0) {
        mediaType = 'Link';
      }

      const statText = (testid) => {
        const node = art.querySelector(`[data-testid="${testid}"]`);
        if (!node) return 0;
        const aria = node.getAttribute('aria-label') || '';
        return parseCompactCount(node.textContent) || parseCompactCount(aria);
      };
      const likes = statText('like') || statText('unlike');
      const reposts = statText('retweet') || statText('unretweet');
      const replies = statText('reply');
      const viewsLink = art.querySelector('a[href$="/analytics"]');
      const views = viewsLink
        ? (parseCompactCount(viewsLink.textContent) || parseCompactCount(viewsLink.getAttribute('aria-label')))
        : 0;

      const item = {
        id,
        order: nextOrderRef.value++,
        url: `https://x.com/${encodeURIComponent(handleRaw)}/status/${encodeURIComponent(id)}`,
        authorName,
        handle: `@${handleRaw}`,
        text,
        ts,
        likes,
        reposts,
        replies,
        views,
        mediaType,
        thumb,
        links,
        searchText: normalizeSearch(`${text} ${authorName} @${handleRaw} ${links.join(' ')}`),
      };
      existingMap.set(id, item);
      added++;
    });

    return added;
  }

  // ---------- Exporters (CSV / JSON / Markdown) ----------
  function buildCsv(items) {
    const header = ['Order', 'Date', 'Author', 'Handle', 'Media', 'Likes', 'Reposts', 'Replies', 'Views', 'Text', 'Links', 'URL'];
    const rows = [header.join(',')];
    for (const b of items) {
      rows.push([
        b.order + 1,
        formatIsoDate(b.ts),
        b.authorName,
        b.handle,
        b.mediaType,
        b.likes,
        b.reposts,
        b.replies,
        b.views,
        b.text,
        (b.links || []).join(' | '),
        b.url,
      ].map(csvCell).join(','));
    }
    return '\uFEFF' + rows.join('\r\n') + '\r\n';
  }

  function buildJson(items) {
    const clean = items.map(({ searchText, ...rest }) => ({
      ...rest,
      date: formatIsoDate(rest.ts),
    }));
    return JSON.stringify(clean, null, 2);
  }

  function buildMarkdown(items) {
    const lines = [
      '# X (Twitter) Bookmarks Export',
      '',
      `- **Exported:** ${new Date().toISOString().slice(0, 10)}`,
      `- **Total Bookmarks:** ${items.length}`,
      '',
      '---',
      '',
    ];
    for (const b of items) {
      const dateStr = formatIsoDate(b.ts) || 'Unknown date';
      lines.push(`## ${b.authorName} (${b.handle}) · ${dateStr}`);
      lines.push('');
      if (b.text) lines.push(b.text);
      lines.push('');
      lines.push(`- **Type:** ${b.mediaType} · **Likes:** ${formatNumber(b.likes)} · **Reposts:** ${formatNumber(b.reposts)} · **Views:** ${formatNumber(b.views)}`);
      lines.push(`- **Post:** ${b.url}`);
      if (b.links && b.links.length) {
        lines.push(`- **Links:** ${b.links.join(', ')}`);
      }
      lines.push('');
      lines.push('---');
      lines.push('');
    }
    return lines.join('\n');
  }

  // ---------- Scoped Styles ----------
  const STYLES = `
    /* Native header button inside X History / Bookmarks bar */
    .x-bm-header-btn {
      appearance: none;
      border: 1px solid rgba(29, 155, 240, 0.5);
      background: rgba(29, 155, 240, 0.16);
      color: #1d9bf0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12.5px;
      font-weight: 700;
      padding: 6px 12px;
      border-radius: 999px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-right: 8px;
      white-space: nowrap;
      transition: background 0.14s ease, color 0.14s ease;
    }
    .x-bm-header-btn:hover {
      background: #1d9bf0;
      color: #ffffff;
    }

    #x-bm-launcher {
      position: fixed;
      top: 10px;
      right: 18px;
      z-index: 99990;
      display: none;
      align-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #x-bm-launcher.x-bm-visible { display: flex; }
    #x-bm-launcher.x-bm-collapsed { right: 0; }
    .x-bm-pill {
      display: inline-flex;
      align-items: center;
      background: linear-gradient(135deg, #0f1419 0%, #1d9bf0 100%);
      border-radius: 999px;
      box-shadow: 0 4px 16px rgba(29, 155, 240, 0.35), 0 1px 3px rgba(0, 0, 0, 0.3);
      overflow: hidden;
      transition: transform 0.15s ease, box-shadow 0.15s ease;
    }
    .x-bm-pill:hover {
      transform: translateY(-1px);
      box-shadow: 0 6px 20px rgba(29, 155, 240, 0.45), 0 2px 5px rgba(0, 0, 0, 0.35);
    }
    .x-bm-open-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: #ffffff;
      font-size: 13px;
      font-weight: 600;
      padding: 9px 12px 9px 14px;
      cursor: pointer;
      white-space: nowrap;
      font-family: inherit;
    }
    .x-bm-hide-btn {
      appearance: none;
      border: none;
      border-left: 1px solid rgba(255, 255, 255, 0.25);
      background: transparent;
      color: rgba(255, 255, 255, 0.92);
      font-size: 14px;
      line-height: 1;
      padding: 9px 11px;
      cursor: pointer;
      font-family: inherit;
    }
    .x-bm-hide-btn:hover { background: rgba(0, 0, 0, 0.18); color: #fff; }
    .x-bm-tab-btn {
      appearance: none;
      border: none;
      background: linear-gradient(135deg, #0f1419 0%, #1d9bf0 100%);
      color: #ffffff;
      font-size: 12px;
      font-weight: 700;
      padding: 9px 11px 9px 13px;
      border-radius: 999px 0 0 999px;
      cursor: pointer;
      box-shadow: 0 3px 12px rgba(29, 155, 240, 0.35);
      font-family: inherit;
    }
    .x-bm-tab-btn:hover { padding-right: 15px; }

    /* Compact floating progress bar while Auto-Scroll is running */
    #x-bm-livebar {
      position: fixed;
      bottom: 22px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 99998;
      display: none;
      align-items: center;
      gap: 12px;
      background: #0f172a;
      color: #ffffff;
      padding: 10px 16px;
      border-radius: 999px;
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.45);
      border: 1px solid rgba(29, 155, 240, 0.5);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      font-weight: 600;
    }
    #x-bm-livebar.x-bm-active { display: flex; }
    .x-bm-live-dot {
      width: 9px;
      height: 9px;
      border-radius: 999px;
      background: #1d9bf0;
      animation: xbmPulse 1.1s infinite ease-in-out;
    }
    @keyframes xbmPulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.82); }
    }
    .x-bm-live-stop {
      appearance: none;
      border: none;
      background: #1d9bf0;
      color: #ffffff;
      font-size: 12px;
      font-weight: 700;
      padding: 6px 12px;
      border-radius: 999px;
      cursor: pointer;
      font-family: inherit;
    }
    .x-bm-live-stop:hover { background: #1484cf; }

    #x-bm-backdrop {
      position: fixed;
      inset: 0;
      z-index: 99999;
      background: rgba(10, 14, 22, 0.62);
      backdrop-filter: blur(3px);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 18px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #x-bm-backdrop.x-bm-open { display: flex; }

    #x-bm-modal {
      width: min(940px, 96vw);
      max-height: 90vh;
      background: #f7f9fc;
      color: #0f1419;
      border-radius: 16px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.38);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      border: 1px solid rgba(0, 0, 0, 0.08);
    }
    .x-bm-header {
      background: #ffffff;
      padding: 14px 18px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .x-bm-title { font-size: 16px; font-weight: 700; margin: 0; color: #0f1419; }
    .x-bm-subtitle { font-size: 12px; color: #536471; margin-top: 2px; }
    .x-bm-close {
      appearance: none;
      border: 1px solid #e2e5ec;
      background: #ffffff;
      color: #495163;
      width: 30px;
      height: 30px;
      border-radius: 8px;
      font-size: 16px;
      cursor: pointer;
    }
    .x-bm-close:hover { background: #f2f4f8; color: #000; }

    .x-bm-controls {
      background: #ffffff;
      padding: 10px 18px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .x-bm-search {
      flex: 1 1 220px;
      min-width: 160px;
      padding: 7px 11px;
      border: 1px solid #d5dae4;
      border-radius: 8px;
      font-size: 13px;
      background: #f9fafc;
      color: #0f1419;
      outline: none;
      font-family: inherit;
    }
    .x-bm-search:focus {
      border-color: #1d9bf0;
      background: #ffffff;
      box-shadow: 0 0 0 3px rgba(29, 155, 240, 0.14);
    }
    .x-bm-select {
      padding: 7px 9px;
      border: 1px solid #d5dae4;
      border-radius: 8px;
      font-size: 12.5px;
      background: #ffffff;
      color: #0f1419;
      font-family: inherit;
    }
    .x-bm-pills { display: flex; gap: 4px; flex-wrap: wrap; }
    .x-bm-filter-btn {
      appearance: none;
      border: 1px solid #d5dae4;
      background: #ffffff;
      color: #3c4654;
      font-size: 12px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 999px;
      cursor: pointer;
      font-family: inherit;
    }
    .x-bm-filter-btn.active {
      background: #0f1419;
      border-color: #0f1419;
      color: #ffffff;
    }

    .x-bm-syncbar {
      background: #f1f5f9;
      padding: 8px 18px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .x-bm-status-text { font-size: 12px; color: #475569; font-weight: 500; }
    .x-bm-btn-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .x-bm-btn {
      appearance: none;
      border: 1px solid #cfd6e1;
      background: #ffffff;
      color: #0f1419;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 11px;
      border-radius: 8px;
      cursor: pointer;
      font-family: inherit;
    }
    .x-bm-btn:hover:not(:disabled) { background: #e8edf5; }
    .x-bm-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .x-bm-btn-primary {
      background: #1d9bf0;
      border-color: #1d9bf0;
      color: #ffffff;
    }
    .x-bm-btn-primary:hover:not(:disabled) { background: #1484cf; border-color: #1484cf; }
    .x-bm-limit-wrap {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: #ffffff;
      border: 1px solid #cfd6e1;
      border-radius: 8px;
      padding: 2px 6px 2px 8px;
      font-size: 11.5px;
      color: #475569;
      font-weight: 600;
    }
    .x-bm-limit-input {
      width: 54px;
      border: none;
      outline: none;
      font-size: 12px;
      font-weight: 700;
      color: #0f1419;
      background: transparent;
      font-family: inherit;
      text-align: center;
    }

    .x-bm-help-bar {
      background: #f8fafc;
      border-bottom: 1px solid #e6e8ee;
      padding: 7px 18px;
      font-size: 11.5px;
      line-height: 1.4;
      color: #475569;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .x-bm-help-title { font-weight: 700; color: #0f172a; font-size: 11.5px; }

    .x-bm-body {
      flex: 1;
      overflow-y: auto;
      padding: 12px 18px;
      min-height: 240px;
    }
    .x-bm-empty {
      text-align: center;
      padding: 36px 20px;
      color: #536471;
      font-size: 13.5px;
      line-height: 1.5;
    }
    .x-bm-list { display: flex; flex-direction: column; gap: 8px; }
    .x-bm-card {
      background: #ffffff;
      border: 1px solid #e5e9f0;
      border-radius: 12px;
      padding: 12px 14px;
      display: flex;
      gap: 12px;
      align-items: flex-start;
    }
    .x-bm-card:hover { border-color: #cbd5e1; }
    .x-bm-thumb {
      width: 68px;
      height: 68px;
      object-fit: cover;
      border-radius: 8px;
      flex-shrink: 0;
      background: #eef2f6;
      border: 1px solid #e2e8f0;
    }
    .x-bm-card-main { flex: 1; min-width: 0; }
    .x-bm-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 5px;
    }
    .x-bm-author { font-size: 13px; font-weight: 700; color: #0f1419; }
    .x-bm-handle { font-size: 12px; color: #536471; margin-left: 5px; font-weight: 400; }
    .x-bm-badge {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      background: #edf5ff;
      color: #1565c0;
    }
    .x-bm-text {
      font-size: 13.5px;
      line-height: 1.48;
      color: #161b22;
      white-space: pre-wrap;
      word-break: break-word;
      margin-bottom: 8px;
    }
    .x-bm-card-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: #536471;
    }
    .x-bm-card-actions { display: flex; gap: 6px; }
    .x-bm-mini-btn {
      appearance: none;
      border: 1px solid #dbe2ec;
      background: #f8fafc;
      color: #334155;
      font-size: 11.5px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 6px;
      cursor: pointer;
      text-decoration: none;
      font-family: inherit;
    }
    .x-bm-mini-btn:hover { background: #e2e8f0; color: #0f172a; }

    /* Unified SaudaLabs Ko-fi footer */
    .x-bm-footer {
      border-top: 1px solid #e6e8ee;
      background: #ffffff;
      padding: 10px 18px;
    }
    .x-bm-kofi-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: #f6fbfe;
      border: 1px solid #d5edf9;
      border-radius: 10px;
      padding: 9px 12px;
      flex-wrap: wrap;
    }
    .x-bm-kofi-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: 12.5px;
      color: #4a5568;
      flex: 1 1 280px;
    }
    .x-bm-kofi-title { font-weight: 700; color: #1f2430; }
    .x-bm-kofi-actions { display: flex; align-items: center; gap: 8px; }
    .x-bm-kofi-link {
      text-decoration: none;
      background: #29abe0;
      color: #ffffff;
      font-weight: 600;
      font-size: 12px;
      padding: 6px 11px;
      border-radius: 8px;
      white-space: nowrap;
    }
    .x-bm-kofi-link:hover { filter: brightness(0.94); }
    .x-bm-kofi-dismiss {
      appearance: none;
      border: none;
      background: transparent;
      color: #7b8498;
      font-size: 14px;
      cursor: pointer;
      padding: 4px 6px;
      border-radius: 6px;
    }
    .x-bm-kofi-dismiss:hover { background: rgba(0, 0, 0, 0.06); color: #222; }
    .x-bm-footer-mini {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 11.5px;
      color: #6b7486;
      flex-wrap: wrap;
    }
    .x-bm-footer-mini a { color: #1d8ec2; text-decoration: none; font-weight: 600; }
    .x-bm-footer-mini a:hover { text-decoration: underline; }
  `;

  function injectStyles() {
    if (document.getElementById('x-bm-styles')) return;
    const style = document.createElement('style');
    style.id = 'x-bm-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- App State ----------
  let bookmarks = loadCachedBookmarks();
  let searchQuery = '';
  let mediaFilter = 'All';
  let sortBy = 'order';
  let isSyncing = false;
  let stopRequested = false;
  let statusMessage = bookmarks.length
    ? `Loaded ${bookmarks.length} saved posts from local cache.`
    : 'Click "Auto-Scroll & Collect" to capture all your bookmarks locally.';
  let btnHidden = readPref(STORAGE_KEYS.btnHidden);
  let kofiDismissed = readPref(STORAGE_KEYS.kofiDismissed);
  let renderLimit = 100;
  let hoveredExportKind = null;
  let searchTimer = null;
  let collectTargetCount = 0; // 0 = All, >0 = stop after N posts

  // DOM refs
  let launcher = null;
  let liveBar = null;
  let liveBarText = null;
  let backdrop = null;
  let searchInput = null;
  let sortSelect = null;
  let filterButtons = {};
  let statusEl = null;
  let helpTitleEl = null;
  let helpBodyEl = null;
  let limitInput = null;
  let collectBtn = null;
  let captureVisibleBtn = null;
  let clearBtn = null;
  let csvBtn = null;
  let jsonBtn = null;
  let mdBtn = null;
  let bodyArea = null;
  let footerArea = null;

  function harvestVisibleNow(silent = false) {
    if (!isBookmarksRoute()) return 0;
    const map = new Map(bookmarks.map((b) => [b.id, b]));
    const ref = { value: bookmarks.length };
    const added = parseVisibleTweetsFromDom(map, ref);
    if (added > 0) {
      bookmarks = Array.from(map.values()).sort((a, b) => a.order - b.order);
      saveCachedBookmarks(bookmarks);
      if (!silent) {
        statusMessage = `Captured ${added} new post${added === 1 ? '' : 's'} (${bookmarks.length} total saved locally).`;
      }
    }
    return added;
  }

  function getExportHelpInfo(kind) {
    const filtered = getFilteredAndSorted();
    const count = filtered.length;
    const postWord = count === 1 ? 'bookmark' : 'bookmarks';

    if (kind === 'csv') {
      return {
        title: `Spreadsheet (.csv) — ${count} ${postWord}`,
        body: `Opens directly in Excel or Google Sheets. Includes ${count} matching ${postWord} with columns: Order, Date, Author, @Handle, Media Type, Likes, Reposts, Replies, Views, Full Text, Expanded Links, and Direct Post URL.`,
      };
    }
    if (kind === 'json') {
      return {
        title: `Structured JSON (.json) — ${count} ${postWord}`,
        body: `Best for full backups, scripts, or importing into other tools. Saves every field (author, date, metrics, full text, thumbnails, links, and direct URL) for ${count} matching ${postWord}.`,
      };
    }
    if (kind === 'md') {
      return {
        title: `Markdown (.md) — ${count} ${postWord}`,
        body: `Ready for Obsidian or Notion. Formats each of the ${count} matching ${postWord} with author heading, date, full post text, engagement stats, and clickable links.`,
      };
    }
    if (kind === 'collect') {
      const targetTxt = collectTargetCount > 0 ? `the latest ${collectTargetCount} bookmarks` : 'all your bookmarks';
      return {
        title: `Auto-Scroll & Collect (${collectTargetCount > 0 ? `Latest ${collectTargetCount}` : 'All'})`,
        body: `Minimizes this window into a slim bottom bar, smoothly scrolls X to capture ${targetTxt} natively, and reopens automatically when done. Leave "Max" empty to collect everything.`,
      };
    }
    if (kind === 'visible') {
      return {
        title: 'Capture Visible Posts',
        body: 'Instantly grabs all posts currently rendered on the page without scrolling — handy if you already scrolled manually.',
      };
    }
    return {
      title: count ? `Ready to export ${count} matching ${postWord}` : 'Collect your bookmarks to start searching & exporting',
      body: 'Hover over Auto-Scroll, CSV, JSON, or Markdown above to see what each option does and which fields are included.',
    };
  }

  function updateExportHelpUI() {
    if (!helpTitleEl || !helpBodyEl) return;
    const info = getExportHelpInfo(hoveredExportKind);
    helpTitleEl.textContent = info.title;
    helpBodyEl.textContent = info.body;
  }

  function renderLauncher() {
    if (!launcher) return;
    launcher.replaceChildren();
    launcher.classList.toggle('x-bm-collapsed', btnHidden);

    if (btnHidden) {
      const tab = el('button', 'x-bm-tab-btn', 'BM');
      tab.type = 'button';
      tab.title = 'Open Bookmarks Search & Export';
      tab.onclick = () => {
        btnHidden = false;
        writePref(STORAGE_KEYS.btnHidden, false);
        renderLauncher();
        openModal();
      };
      launcher.appendChild(tab);
      return;
    }

    const pill = el('div', 'x-bm-pill');
    const openBtn = el('button', 'x-bm-open-btn', 'Export Bookmarks');
    openBtn.type = 'button';
    openBtn.onclick = () => openModal();

    const hideBtn = el('button', 'x-bm-hide-btn', '×');
    hideBtn.type = 'button';
    hideBtn.title = 'Collapse button to side edge';
    hideBtn.onclick = (e) => {
      e.stopPropagation();
      btnHidden = true;
      writePref(STORAGE_KEYS.btnHidden, true);
      renderLauncher();
    };

    pill.append(openBtn, hideBtn);
    launcher.appendChild(pill);
  }

  function renderFooter() {
    if (!footerArea) return;
    footerArea.replaceChildren();

    if (!kofiDismissed) {
      const card = el('div', 'x-bm-kofi-card');
      const textBox = el('div', 'x-bm-kofi-text');
      textBox.appendChild(el('span', 'x-bm-kofi-title', '☕ 100% free, open & private — built by an indie maker (SaudaLabs)'));
      textBox.appendChild(
        el('span', '', 'Saved you time, or want a feature / custom tweak? Say hi or support development on Ko-fi.')
      );
      const actions = el('div', 'x-bm-kofi-actions');
      const link = el('a', 'x-bm-kofi-link', '☕ Support or Request on Ko-fi ↗');
      link.href = KOFI_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      const dismiss = el('button', 'x-bm-kofi-dismiss', '✕');
      dismiss.type = 'button';
      dismiss.title = 'Dismiss support card';
      dismiss.onclick = () => {
        kofiDismissed = true;
        writePref(STORAGE_KEYS.kofiDismissed, true);
        renderFooter();
      };

      actions.append(link, dismiss);
      card.append(textBox, actions);
      footerArea.appendChild(card);
    } else {
      const mini = el('div', 'x-bm-footer-mini');
      mini.appendChild(el('span', '', '100% local in your browser · Zero data collected'));
      const supportLink = el('a', '', '☕ Support or request features on Ko-fi ↗');
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.appendChild(supportLink);
      footerArea.appendChild(mini);
    }
  }

  function getFilteredAndSorted() {
    const q = normalizeSearch(searchQuery.trim());
    let list = bookmarks;
    if (mediaFilter !== 'All') {
      list = list.filter((b) => b.mediaType === mediaFilter);
    }
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      list = list.filter((b) => terms.every((t) => b.searchText.includes(t)));
    }
    const sorted = list.slice();
    switch (sortBy) {
      case 'newest': sorted.sort((a, b) => (b.ts || 0) - (a.ts || 0)); break;
      case 'oldest': sorted.sort((a, b) => (a.ts || 0) - (b.ts || 0)); break;
      case 'likes': sorted.sort((a, b) => (b.likes || 0) - (a.likes || 0)); break;
      case 'reposts': sorted.sort((a, b) => (b.reposts || 0) - (a.reposts || 0)); break;
      case 'views': sorted.sort((a, b) => (b.views || 0) - (a.views || 0)); break;
      default: sorted.sort((a, b) => (a.order || 0) - (b.order || 0)); break;
    }
    return sorted;
  }

  function updateControlsState() {
    const filtered = getFilteredAndSorted();
    collectBtn.disabled = isSyncing || !isBookmarksRoute();
    captureVisibleBtn.disabled = isSyncing || !isBookmarksRoute();
    clearBtn.disabled = isSyncing || bookmarks.length === 0;
    const noExport = filtered.length === 0;
    csvBtn.disabled = noExport;
    jsonBtn.disabled = noExport;
    mdBtn.disabled = noExport;
    statusEl.textContent = statusMessage + (bookmarks.length ? ` · Showing ${filtered.length} of ${bookmarks.length}` : '');
    updateExportHelpUI();
  }

  function renderList() {
    if (!bodyArea) return;
    bodyArea.replaceChildren();
    updateControlsState();

    const filtered = getFilteredAndSorted();
    if (!bookmarks.length) {
      bodyArea.appendChild(
        el('div', 'x-bm-empty', 'No bookmarks captured yet. Click "Auto-Scroll & Collect All" to gather your entire saved list automatically, or scroll the page manually.')
      );
      return;
    }
    if (!filtered.length) {
      bodyArea.appendChild(el('div', 'x-bm-empty', 'No bookmarks match your current search or filter.'));
      return;
    }

    const listEl = el('div', 'x-bm-list');
    const frag = document.createDocumentFragment();
    const visible = filtered.slice(0, renderLimit);

    for (const b of visible) {
      const card = el('div', 'x-bm-card');
      if (b.thumb) {
        const img = document.createElement('img');
        img.className = 'x-bm-thumb';
        img.src = b.thumb;
        img.alt = '';
        img.loading = 'lazy';
        card.appendChild(img);
      }

      const main = el('div', 'x-bm-card-main');
      const head = el('div', 'x-bm-card-head');
      const who = el('div');
      who.appendChild(el('span', 'x-bm-author', b.authorName));
      who.appendChild(el('span', 'x-bm-handle', `${b.handle}${b.ts ? ' · ' + formatDate(b.ts) : ''}`));
      head.append(who, el('span', 'x-bm-badge', b.mediaType));

      const textEl = el('div', 'x-bm-text', b.text || '(No text — media/link post)');

      const foot = el('div', 'x-bm-card-foot');
      const stats = el(
        'span',
        '',
        `♥ ${formatNumber(b.likes)}  ·  ↻ ${formatNumber(b.reposts)}  ·  💬 ${formatNumber(b.replies)}${b.views ? '  ·  👁 ' + formatNumber(b.views) : ''}`
      );

      const actions = el('div', 'x-bm-card-actions');
      const copyTxtBtn = el('button', 'x-bm-mini-btn', 'Copy Text');
      copyTxtBtn.type = 'button';
      copyTxtBtn.onclick = async () => {
        const ok = await copyToClipboard(b.text || b.url);
        copyTxtBtn.textContent = ok ? 'Copied!' : 'Failed';
        setTimeout(() => { copyTxtBtn.textContent = 'Copy Text'; }, 1200);
      };

      const copyLinkBtn = el('button', 'x-bm-mini-btn', 'Copy Link');
      copyLinkBtn.type = 'button';
      copyLinkBtn.onclick = async () => {
        const ok = await copyToClipboard(b.url);
        copyLinkBtn.textContent = ok ? 'Copied!' : 'Failed';
        setTimeout(() => { copyLinkBtn.textContent = 'Copy Link'; }, 1200);
      };

      const openLink = el('a', 'x-bm-mini-btn', 'Open ↗');
      openLink.href = b.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';

      actions.append(copyTxtBtn, copyLinkBtn, openLink);
      foot.append(stats, actions);
      main.append(head, textEl, foot);
      card.appendChild(main);
      frag.appendChild(card);
    }

    listEl.appendChild(frag);
    bodyArea.appendChild(listEl);

    if (filtered.length > renderLimit) {
      const moreWrap = el('div', 'x-bm-empty');
      moreWrap.style.padding = '14px';
      const moreBtn = el('button', 'x-bm-btn', `Show more (${filtered.length - renderLimit} remaining)`);
      moreBtn.type = 'button';
      moreBtn.onclick = () => {
        renderLimit += 100;
        renderList();
      };
      moreWrap.appendChild(moreBtn);
      bodyArea.appendChild(moreWrap);
    }
  }

  function ensureLiveBar() {
    if (liveBar) return;
    liveBar = el('div');
    liveBar.id = 'x-bm-livebar';
    liveBarText = el('span', '', 'Collecting bookmarks...');
    const stopBtn = el('button', 'x-bm-live-stop', 'Stop & View Results');
    stopBtn.type = 'button';
    stopBtn.onclick = () => { stopRequested = true; };
    liveBar.append(el('span', 'x-bm-live-dot'), liveBarText, stopBtn);
    document.body.appendChild(liveBar);
  }

  async function runAutoScrollCollect() {
    if (isSyncing || !isBookmarksRoute()) return;
    isSyncing = true;
    stopRequested = false;

    // Collapse modal into slim bottom progress bar so X scrolls & loads natively at full speed
    closeModal();
    ensureLiveBar();
    liveBar.classList.add('x-bm-active');

    const map = new Map(bookmarks.map((b) => [b.id, b]));
    const nextOrderRef = { value: bookmarks.length };
    const startCount = bookmarks.length;
    const goal = collectTargetCount > 0 ? collectTargetCount : 0;
    let idleRounds = 0;

    try {
      while (!stopRequested && idleRounds < 6) {
        const added = parseVisibleTweetsFromDom(map, nextOrderRef);
        if (added > 0) {
          idleRounds = 0;
          bookmarks = Array.from(map.values()).sort((a, b) => a.order - b.order);
          saveCachedBookmarks(bookmarks);
        } else {
          idleRounds++;
        }
        const collectedThisRun = bookmarks.length - startCount;
        liveBarText.textContent = goal > 0
          ? `Collecting latest ${goal}… ${Math.min(bookmarks.length, goal)} / ${goal} posts`
          : `Auto-scrolling X… ${bookmarks.length} saved posts collected`;

        if (goal > 0 && (bookmarks.length >= goal || collectedThisRun >= goal)) {
          break;
        }

        const beforeY = window.scrollY;
        window.scrollBy({ top: Math.max(760, Math.round(window.innerHeight * 0.85)), behavior: 'smooth' });
        await sleep(1150);
        if (window.scrollY === beforeY && added === 0) {
          idleRounds++;
        }
      }
      statusMessage = stopRequested
        ? `Stopped at ${bookmarks.length} bookmarks (saved locally).`
        : goal > 0
          ? `Done! Collected up to ${goal} bookmarks (${bookmarks.length} saved locally).`
          : `Finished! ${bookmarks.length} bookmarks collected & saved locally.`;
    } finally {
      isSyncing = false;
      stopRequested = false;
      if (liveBar) liveBar.classList.remove('x-bm-active');
      openModal();
    }
  }

  function flashButton(btn, label) {
    const orig = btn.textContent;
    btn.textContent = label;
    setTimeout(() => { btn.textContent = orig; }, 1400);
  }

  function buildModal() {
    if (backdrop) return;
    backdrop = el('div');
    backdrop.id = 'x-bm-backdrop';
    backdrop.onclick = (e) => {
      if (e.target === backdrop) closeModal();
    };

    const modal = el('div');
    modal.id = 'x-bm-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Bookmarks Search & Export for X');

    const header = el('div', 'x-bm-header');
    const titleBox = el('div');
    titleBox.appendChild(el('h2', 'x-bm-title', 'Bookmarks Search & Export for X'));
    titleBox.appendChild(el('div', 'x-bm-subtitle', '100% local in your browser · Works on x.com/i/history & /i/bookmarks'));
    const closeBtn = el('button', 'x-bm-close', '✕');
    closeBtn.type = 'button';
    closeBtn.onclick = () => closeModal();
    header.append(titleBox, closeBtn);

    const controls = el('div', 'x-bm-controls');
    searchInput = el('input', 'x-bm-search');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search bookmarks by text, @handle, hashtag, or link...';
    searchInput.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = searchInput.value;
        renderLimit = 100;
        renderList();
      }, 110);
    };

    const pills = el('div', 'x-bm-pills');
    ['All', 'Photo', 'Video', 'Link', 'Text'].forEach((kind) => {
      const label = kind === 'Photo' ? 'Photos' : kind === 'Video' ? 'Videos' : kind === 'Link' ? 'Links' : kind;
      const btn = el('button', 'x-bm-filter-btn' + (kind === mediaFilter ? ' active' : ''), label);
      btn.type = 'button';
      btn.onclick = () => {
        mediaFilter = kind;
        renderLimit = 100;
        Object.entries(filterButtons).forEach(([k, b]) => b.classList.toggle('active', k === mediaFilter));
        renderList();
      };
      filterButtons[kind] = btn;
      pills.appendChild(btn);
    });

    sortSelect = el('select', 'x-bm-select');
    [
      ['order', 'Sort: Saved Order'],
      ['newest', 'Sort: Newest Post'],
      ['oldest', 'Sort: Oldest Post'],
      ['likes', 'Sort: Most Likes'],
      ['reposts', 'Sort: Most Reposts'],
      ['views', 'Sort: Most Views'],
    ].forEach(([val, label]) => {
      const opt = el('option', '', label);
      opt.value = val;
      sortSelect.appendChild(opt);
    });
    sortSelect.onchange = () => {
      sortBy = sortSelect.value;
      renderList();
    };

    controls.append(searchInput, pills, sortSelect);

    const syncbar = el('div', 'x-bm-syncbar');
    statusEl = el('div', 'x-bm-status-text', statusMessage);

    const btnGroup = el('div', 'x-bm-btn-group');

    const limitWrap = el('label', 'x-bm-limit-wrap');
    limitWrap.title = 'Optional: type how many latest bookmarks to collect (e.g. 50). Leave blank for All.';
    limitWrap.appendChild(document.createTextNode('Max:'));
    limitInput = el('input', 'x-bm-limit-input');
    limitInput.type = 'number';
    limitInput.min = '1';
    limitInput.max = '5000';
    limitInput.placeholder = 'All';
    limitInput.oninput = () => {
      const v = parseInt(limitInput.value, 10);
      collectTargetCount = Number.isFinite(v) && v > 0 ? v : 0;
      collectBtn.textContent = collectTargetCount > 0
        ? `Auto-Scroll Latest ${collectTargetCount}`
        : 'Auto-Scroll & Collect All';
      updateExportHelpUI();
    };
    limitWrap.appendChild(limitInput);

    collectBtn = el('button', 'x-bm-btn x-bm-btn-primary', 'Auto-Scroll & Collect All');
    collectBtn.type = 'button';
    collectBtn.onclick = () => runAutoScrollCollect();

    captureVisibleBtn = el('button', 'x-bm-btn', 'Capture Visible');
    captureVisibleBtn.type = 'button';
    captureVisibleBtn.onclick = () => {
      const added = harvestVisibleNow(false);
      if (added === 0) statusMessage = `All visible posts already captured (${bookmarks.length} total).`;
      renderList();
    };

    csvBtn = el('button', 'x-bm-btn', 'CSV');
    csvBtn.type = 'button';
    csvBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`x-bookmarks-${new Date().toISOString().slice(0, 10)}.csv`, buildCsv(list), 'text/csv;charset=utf-8');
      flashButton(csvBtn, 'Saved');
    };

    jsonBtn = el('button', 'x-bm-btn', 'JSON');
    jsonBtn.type = 'button';
    jsonBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`x-bookmarks-${new Date().toISOString().slice(0, 10)}.json`, buildJson(list), 'application/json;charset=utf-8');
      flashButton(jsonBtn, 'Saved');
    };

    mdBtn = el('button', 'x-bm-btn', 'Markdown');
    mdBtn.type = 'button';
    mdBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`x-bookmarks-${new Date().toISOString().slice(0, 10)}.md`, buildMarkdown(list), 'text/markdown;charset=utf-8');
      flashButton(mdBtn, 'Saved');
    };

    clearBtn = el('button', 'x-bm-btn', 'Clear');
    clearBtn.type = 'button';
    clearBtn.title = 'Clear local bookmark cache';
    clearBtn.onclick = () => {
      bookmarks = [];
      clearCachedBookmarks();
      statusMessage = 'Local cache cleared.';
      renderList();
    };

    const bindHelp = (btn, kind) => {
      const show = () => {
        hoveredExportKind = kind;
        btn.title = getExportHelpInfo(kind).body;
        updateExportHelpUI();
      };
      btn.onmouseenter = show;
      btn.onfocus = show;
    };
    bindHelp(collectBtn, 'collect');
    bindHelp(captureVisibleBtn, 'visible');
    bindHelp(csvBtn, 'csv');
    bindHelp(jsonBtn, 'json');
    bindHelp(mdBtn, 'md');

    btnGroup.onmouseleave = () => {
      hoveredExportKind = null;
      updateExportHelpUI();
    };
    btnGroup.append(limitWrap, collectBtn, captureVisibleBtn, csvBtn, jsonBtn, mdBtn, clearBtn);
    syncbar.append(statusEl, btnGroup);

    const helpBar = el('div', 'x-bm-help-bar');
    helpTitleEl = el('div', 'x-bm-help-title', '');
    helpBodyEl = el('div', '', '');
    helpBar.append(helpTitleEl, helpBodyEl);

    bodyArea = el('div', 'x-bm-body');
    footerArea = el('div', 'x-bm-footer');

    modal.append(header, controls, syncbar, helpBar, bodyArea, footerArea);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && backdrop.classList.contains('x-bm-open')) {
        closeModal();
      }
    });

    renderFooter();
    renderList();
  }

  function openModal() {
    buildModal();
    if (isBookmarksRoute()) {
      harvestVisibleNow(false);
    }
    backdrop.classList.add('x-bm-open');
    renderList();
    setTimeout(() => { if (searchInput) searchInput.focus(); }, 60);
  }

  function closeModal() {
    if (backdrop) backdrop.classList.remove('x-bm-open');
  }

  function mountNativeHeaderButton() {
    if (!isBookmarksRoute()) {
      const old = document.getElementById('x-bm-native-header-btn');
      if (old) old.remove();
      return false;
    }
    // Mount cleanly inside the top sticky header of x.com/i/history or /i/bookmarks
    const primaryCol = document.querySelector('[data-testid="primaryColumn"]');
    if (!primaryCol) return false;
    const searchBtn = primaryCol.querySelector('button[aria-label*="Search" i], button[aria-label*="Buscar" i], a[href*="search"], svg path[d*="M10.25 3.75"]')?.closest('button, a');
    const heading = primaryCol.querySelector('h2[role="heading"]');
    const targetParent =
      (searchBtn && searchBtn.parentElement) ||
      (heading && heading.closest('div[style*="align-items"], div[class]')?.parentElement);
    if (!targetParent) return false;

    let btn = document.getElementById('x-bm-native-header-btn');
    if (!btn) {
      btn = el('button', 'x-bm-header-btn', 'Export');
      btn.id = 'x-bm-native-header-btn';
      btn.type = 'button';
      btn.title = 'Search, filter & export your X bookmarks (CSV / JSON / Markdown)';
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        openModal();
      };
    }
    if (btn.parentElement !== targetParent) {
      if (searchBtn && searchBtn.parentElement === targetParent) {
        targetParent.insertBefore(btn, searchBtn);
      } else {
        targetParent.appendChild(btn);
      }
    }
    return true;
  }

  function syncRoute() {
    const visible = isBookmarksRoute();
    const headerMounted = mountNativeHeaderButton();
    if (launcher) {
      // Top-right pill only shows as clean fallback if header button wasn't mounted
      launcher.classList.toggle('x-bm-visible', visible && !headerMounted);
    }
    if (visible && !isSyncing) {
      harvestVisibleNow(true);
    }
  }

  function registerToolbarListener() {
    const api = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);
    if (!api || !api.runtime || !api.runtime.onMessage) return;
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SAUDALABS_XBM_OPEN') return undefined;
      // Open immediately on /i/history or /i/bookmarks, OR if user already has cached bookmarks!
      if (isBookmarksRoute() || bookmarks.length > 0) {
        openModal();
        sendResponse({ opened: true });
        return false;
      }
      sendResponse({
        opened: false,
        reason: 'Open x.com/i/bookmarks (or x.com/i/history) using the button below, then click Export or this toolbar icon.',
      });
      return false;
    });
  }

  function init() {
    injectStyles();
    launcher = el('div');
    launcher.id = 'x-bm-launcher';
    document.body.appendChild(launcher);
    renderLauncher();
    registerToolbarListener();
    syncRoute();

    window.addEventListener('popstate', () => setTimeout(syncRoute, 200));
    setInterval(syncRoute, 1200);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
