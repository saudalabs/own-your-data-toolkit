(() => {
  // Everything lives in one function scope, so X's own scripts never see our variables
  // and we never trip over theirs. It is the polite way to be a guest on someone else's page.
  'use strict';

  // Injected twice? Then the second copy leaves quietly. Two exporters would just argue.
  if (window.__X_BOOKMARKS_EXPORTER_LOADED__) return;
  window.__X_BOOKMARKS_EXPORTER_LOADED__ = true;

  // The tip jar. It opens in a new tab and never follows you around.
  const KOFI_URL = 'https://ko-fi.com/saudalabs';
  // localStorage keys. The bookmark cache gets the account handle appended, so two accounts
  // on the same browser do not end up sharing a shelf.
  const STORAGE_KEYS = {
    btnHidden: 'x_bm_btn_hidden',
    kofiDismissed: 'x_bm_kofi_dismissed',
    cache: 'x_bm_local_cache_v1',
  };

  // Poor man's pause button for the scroll loop.
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Firefox calls it browser, Chromium calls it chrome. Same i18n, different coat.
  const i18nApi = (typeof browser !== 'undefined' && browser.i18n)
    ? browser.i18n
    : (typeof chrome !== 'undefined' && chrome.i18n ? chrome.i18n : null);

  // Translated text for the browser's language; a missing key shows up as itself
  function t(key, ...values) {
    let msg = '';
    try {
      msg = i18nApi ? i18nApi.getMessage(key, values.map(String)) : '';
    } catch (_) {}
    return msg || key;
  }

  // Browser language, used for dates and big numbers so they look familiar to the reader.
  function uiLang() {
    try {
      return (i18nApi && i18nApi.getUILanguage()) || navigator.language || 'en-US';
    } catch (_) {
      return 'en-US';
    }
  }

  // Media kinds stay English in the data (filters, CSV, JSON); only the labels on screen are translated.
  const MEDIA_LABEL_KEYS = { Photo: 'x_mediaPhoto', Video: 'x_mediaVideo', Link: 'x_mediaLink', Text: 'x_mediaText' };
  const FILTER_LABEL_KEYS = { All: 'x_filterAll', Photo: 'x_filterPhotos', Video: 'x_filterVideos', Link: 'x_filterLinks', Text: 'x_filterText' };

  function mediaLabel(kind) {
    return MEDIA_LABEL_KEYS[kind] ? t(MEDIA_LABEL_KEYS[kind]) : kind;
  }

  // Tiny on/off preferences kept in localStorage. Private browsing may refuse; we shrug and carry on.
  function readPref(key) {
    try { return localStorage.getItem(key) === '1'; } catch (_) { return false; }
  }

  function writePref(key, value) {
    try {
      if (value) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch (_) {}
  }

  // Lowercase and strip accents, so searching "cafe" also finds "café" (and nobody has to care).
  function normalizeSearch(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  // The cache is kept per account: x_bm_local_cache_v1:<handle>
  // Which account the cache belongs to. Unknown until X's side menu has shown up.
  let cacheHandle = null;

  // Storage key for the current account, or null while we do not know who is logged in.
  function cacheKey() {
    return cacheHandle ? `${STORAGE_KEYS.cache}:${cacheHandle}` : null;
  }

  // Handle of the logged-in account, read from the profile link in X's side navigation
  // X shows the profile link in its side navigation; its href is the logged-in handle.
  function detectAccountHandle() {
    const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    const m = a && (a.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]+)\/?$/);
    return m ? m[1].toLowerCase() : null;
  }

  // Reads this account's cache. The first account detected also inherits the old shared cache,
  // which is then deleted, so nothing saved before the per-account change is lost.
  function loadCachedBookmarks() {
    const key = cacheKey();
    if (!key) return [];
    try {
      let raw = localStorage.getItem(key);
      if (!raw) {
        // The old global cache goes to the first account detected, then it is deleted
        const legacy = localStorage.getItem(STORAGE_KEYS.cache);
        if (legacy) {
          localStorage.setItem(key, legacy);
          localStorage.removeItem(STORAGE_KEYS.cache);
          raw = legacy;
        }
      }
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

  // Returns true only when the whole list was stored
  function saveCachedBookmarks(list) {
    const key = cacheKey();
    if (!key) return false;
    try {
      const slim = list.slice(0, 5000).map(({ searchText, ...rest }) => rest);
      localStorage.setItem(key, JSON.stringify(slim));
      return list.length <= 5000;
    } catch (_) {
      return false;
    }
  }

  // Forgets the cache of the current account only.
  // Saving rewrites the whole list as one long text, and the page stands still meanwhile.
  // So while you scroll we save every few seconds instead of after every new post.
  let saveTimer = null;
  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(saveNow, 6000);
  }

  // Writes whatever is still waiting. Also called when you leave the page.
  function saveNow() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    saveCachedBookmarks(bookmarks);
  }

  function clearCachedBookmarks() {
    clearTimeout(saveTimer); // or the list would rise from the dead six seconds later
    saveTimer = null;
    const key = cacheKey();
    try { if (key) localStorage.removeItem(key); } catch (_) {}
  }

  // Supports both classic /i/bookmarks AND X's unified /i/history (Saved Items / Bookmarks / Likes)
  function isBookmarksRoute() {
    return /^\/i\/(bookmarks|history)(\/|$)/i.test(location.pathname);
  }

  // Thousands separators for the Markdown export and the cards.
  function formatNumber(n) {
    return (Number(n) || 0).toLocaleString('en-US');
  }

  // Turns the counters X prints ("1.2K", "2,3 mil", "1,2 mi", "1.234") back into plain numbers.
  // English and Brazilian Portuguese write them differently, so both are handled here.
  function parseCompactCount(str) {
    if (!str) return 0;
    const raw = String(str).trim().replace(/\u00a0/g, ' ').toUpperCase();
    // Handle Portuguese "1 mil" / "2,3 mil" as well as English "1.2K" / "3M"
    const milMatch = raw.match(/([\d.,]+)\s*MIL(?!H)/);
    if (milMatch) {
      const v = parseFloat(milMatch[1].replace(/\./g, '').replace(',', '.'));
      return Number.isNaN(v) ? 0 : Math.round(v * 1000);
    }
    // pt-BR "mi" / "milhões" (million) and "bi" / "bilhões" (billion)
    const bigMatch = raw.match(/([\d.,]+)\s*(MILH(?:ÃO|ÕES)|BILH(?:ÃO|ÕES)|MIO|MI|BI)(?![A-Z])/);
    if (bigMatch) {
      const v = parseFloat(bigMatch[1].replace(/\./g, '').replace(',', '.'));
      const mult = /^B/.test(bigMatch[2]) ? 1e9 : 1e6;
      return Number.isNaN(v) ? 0 : Math.round(v * mult);
    }
    // pt-BR thousands separator: "1.234" or "1,234" with no K/M/B suffix is a whole number
    const thousands = raw.match(/^(\d{1,3}(?:[.,]\d{3})+)(?![\d.,])\s*([A-Z]*)/);
    if (thousands && !/^[KMB]$/.test(thousands[2])) {
      return parseInt(thousands[1].replace(/[.,]/g, ''), 10);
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

  // Human date for the cards, in the browser's language.
  function formatDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(uiLang(), { month: 'short', day: 'numeric', year: 'numeric' });
  }

  // YYYY-MM-DD for exports: boring, sortable and understood everywhere.
  function formatIsoDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toISOString().slice(0, 10);
  }

  // Stops spreadsheets from running post text or names that start with = + - @ as formulas
  function csvText(value) {
    const str = String(value ?? '');
    return /^[=+\-@\t\r]/.test(str) ? "'" + str : str;
  }

  // Quotes a cell only when it has to (commas, quotes, line breaks).
  function csvCell(value) {
    const str = String(value ?? '');
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  // Modern clipboard first; if the page refuses, the old hidden-textarea trick still works.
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

  // Saves text as a file without a server: a temporary link, one click, then clean up.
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

  // Shorthand for making an element. textContent only, never innerHTML, so tweet text cannot sneak in markup.
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // Text of a node, keeping emoji (X draws them as <img alt="...">)
  function nodeText(node) {
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1) return '';
    if (node.tagName === 'IMG') return node.getAttribute('alt') || '';
    let out = '';
    node.childNodes.forEach((c) => { out += nodeText(c); });
    return out;
  }

  // ---------- Resilient Live DOM Tweet Collector ----------
  // Reads the posts currently on screen. X recycles its list while you scroll, so this runs often
  // and skips ids it already knows. Selectors lean on data-testid, which changes less than class names
  // (less, not never: if X redesigns, this is the first place to look).
  function parseVisibleTweetsFromDom(existingMap, nextOrderRef, maxCount = Infinity) {
    const candidates = document.querySelectorAll(
      'article[data-testid="tweet"], article[role="article"], [data-testid="tweet"], div[role="article"]'
    );
    const seenEls = new Set();
    let added = 0;

    for (const art of candidates) {
      if (existingMap.size >= maxCount) break;
      if (seenEls.has(art)) continue;
      seenEls.add(art);
      // Skip nested quoted tweets so we only count each top-level bookmark card once.
      if (art.parentElement && art.parentElement.closest('article[data-testid="tweet"], [data-testid="tweet"]')) {
        continue;
      }

      // Extract pathname safely from relative or absolute status URLs.
      const parseStatusLink = (a) => {
        if (!a) return null;
        const rawHref = a.getAttribute('href') || a.href || '';
        if (!rawHref.includes('/status/')) return null;
        let path = rawHref;
        try { path = new URL(rawHref, location.origin).pathname; } catch (_) {}
        const std = path.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
        if (std && std[1] !== 'i') return { a, handle: std[1], id: std[2] };
        const web = path.match(/^\/i\/(?:web\/)?status\/(\d+)(?:\/|$)/);
        if (web) return { a, handle: 'i', id: web[1] };
        return null;
      };

      // Prefer the link wrapping <time> (handles extra wrappers inside <a>), then any non-card status link.
      let parsedLink = null;
      const timeEl = art.querySelector('time');
      if (timeEl) {
        parsedLink = parseStatusLink(timeEl.closest('a'));
      }
      if (!parsedLink) {
        for (const a of art.querySelectorAll('a[href*="/status/"]')) {
          if (a.closest('[data-testid="card.wrapper"]')) continue;
          const hit = parseStatusLink(a);
          if (hit) { parsedLink = hit; break; }
        }
      }
      if (!parsedLink) continue;

      const handleRaw = parsedLink.handle;
      const id = parsedLink.id;
      if (existingMap.has(id)) continue;

      const userNameBlock = art.querySelector('[data-testid="User-Name"]');
      let authorName = handleRaw;
      if (userNameBlock) {
        const nameSpans = Array.from(userNameBlock.querySelectorAll('span'))
          .map((s) => nodeText(s).trim())
          .filter((t) => t && !t.startsWith('@') && t !== '·');
        if (nameSpans.length > 0) authorName = nameSpans[0];
      }

      const textEl = art.querySelector('[data-testid="tweetText"]');
      const text = textEl ? nodeText(textEl).trim() : '';

      const iso = timeEl ? timeEl.getAttribute('datetime') : '';
      const ts = iso ? Date.parse(iso) || 0 : 0;

      const hasVideo = Boolean(art.querySelector('[data-testid="videoPlayer"], [data-testid="videoComponent"], video'));
      const photoImg = art.querySelector('[data-testid="tweetPhoto"] img');
      const cardLink = art.querySelector('[data-testid="card.wrapper"] a[href^="http"]');

      const links = [];
      if (textEl) {
        textEl.querySelectorAll('a[href^="http"]').forEach((a) => {
          const shown = (a.textContent || '').trim();
          const val = (/^https?:\/\//i.test(shown) && !shown.includes('…')) ? shown : a.href;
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
        url: handleRaw === 'i'
          ? `https://x.com/i/web/status/${encodeURIComponent(id)}`
          : `https://x.com/${encodeURIComponent(handleRaw)}/status/${encodeURIComponent(id)}`,
        authorName,
        handle: handleRaw === 'i' ? '' : `@${handleRaw}`,
        text,
        ts,
        likes,
        reposts,
        replies,
        views,
        mediaType,
        thumb,
        links,
        searchText: normalizeSearch(`${text} ${authorName} ${handleRaw === 'i' ? '' : '@' + handleRaw} ${links.join(' ')}`),
      };
      existingMap.set(id, item);
      added++;
    }

    return added;
  }

  // ---------- Exporters (CSV / JSON / Markdown) ----------
  // The BOM at the front makes Excel read the file as UTF-8 instead of turning accents into confetti.
  function buildCsv(items) {
    const header = ['Order', 'Date', 'Author', 'Handle', 'Media', 'Likes', 'Reposts', 'Replies', 'Views', 'Text', 'Links', 'URL'];
    const rows = [header.join(',')];
    for (const b of items) {
      rows.push([
        b.order + 1,
        formatIsoDate(b.ts),
        csvText(b.authorName),
        b.handle,
        b.mediaType,
        b.likes,
        b.reposts,
        b.replies,
        b.views,
        csvText(b.text),
        (b.links || []).join(' | '),
        b.url,
      ].map(csvCell).join(','));
    }
    return '\uFEFF' + rows.join('\r\n') + '\r\n';
  }

  // Every field except the search helper, plus a readable date.
  function buildJson(items) {
    const clean = items.map(({ searchText, ...rest }) => ({
      ...rest,
      date: formatIsoDate(rest.ts),
    }));
    return JSON.stringify(clean, null, 2);
  }

  // Notes-friendly export. The headings stay in English on purpose so files look the same for everyone.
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
  // All CSS lives here, prefixed x-bm- so it cannot touch X's own styling (and vice versa).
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
      background: rgba(10, 14, 22, 0.72);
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
      gap: 8px;
      background: #ffffff;
      border: 1px solid #cfd6e1;
      border-radius: 8px;
      padding: 3px 6px 3px 10px;
      font-size: 12px;
      color: #334155;
      font-weight: 600;
    }
    .x-bm-limit-label {
      white-space: nowrap;
      line-height: 1;
    }
    .x-bm-limit-input {
      width: 58px;
      border: 1px solid #d5dae4;
      border-radius: 5px;
      padding: 2px 6px;
      outline: none;
      font-size: 12px;
      font-weight: 700;
      color: #0f1419;
      background: #f8fafc;
      font-family: inherit;
      text-align: center;
    }
    .x-bm-limit-input:focus {
      border-color: #1d9bf0;
      background: #ffffff;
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
      content-visibility: auto; contain-intrinsic-size: auto 130px; /* cards off screen cost nothing until you scroll to them */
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

  // Adds the stylesheet once.
  function injectStyles() {
    if (document.getElementById('x-bm-styles')) return;
    const style = document.createElement('style');
    style.id = 'x-bm-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- App State ----------
  // The whole collection, in memory. The cache on disk is only a copy.
  let bookmarks = [];
  let searchQuery = '';
  let mediaFilter = 'All';
  let sortBy = 'order';
  // True while auto-scroll is running; several buttons politely step aside.
  let isSyncing = false;
  let stopRequested = false;
  let statusMessage = t('x_statusHint');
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

  // Loads the cache of the logged-in account; reloads it if the account changes
  // Loads the cache of whoever is logged in, and swaps it if they switch accounts.
  // Anything harvested before we knew the account is kept and merged in.
  function refreshCacheOwner() {
    const handle = detectAccountHandle();
    if (!handle || handle === cacheHandle) return;
    saveNow(); // still under the previous account's name
    const memory = cacheHandle ? [] : bookmarks;
    cacheHandle = handle;
    const stored = loadCachedBookmarks();
    const ids = new Set(stored.map((b) => b.id));
    bookmarks = stored.concat(memory.filter((b) => !ids.has(b.id))).map((b, i) => ({ ...b, order: i }));
    if (bookmarks.length && !isSyncing) {
      statusMessage = t('x_statusLoaded', bookmarks.length);
    }
  }

  // Quietly grabs what is on screen right now. Only does anything on the bookmarks page.
  let known = new Map(); // id -> bookmark; rebuilt only when the list itself was replaced
  let knownFor = null;

  function harvestVisibleNow(silent = false) {
    if (!isBookmarksRoute()) return 0;
    if (knownFor !== bookmarks) known = new Map(bookmarks.map((b) => [b.id, b]));
    const ref = { value: bookmarks.length };
    const added = parseVisibleTweetsFromDom(known, ref);
    if (added > 0) {
      bookmarks = Array.from(known.values()).sort((a, b) => a.order - b.order);
      saveSoon();
      if (!silent) {
        statusMessage = t(added === 1 ? 'x_statusCapturedOne' : 'x_statusCapturedMany', added, bookmarks.length);
      }
    }
    knownFor = bookmarks;
    return added;
  }

  // Text for the explanation bar: it changes with whichever button the mouse is hovering.
  function getExportHelpInfo(kind) {
    const filtered = getFilteredAndSorted();
    const count = filtered.length;
    const postWord = count === 1 ? t('x_bookmarkOne') : t('x_bookmarkMany');

    if (kind === 'csv') {
      return {
        title: t('x_helpCsvTitle', count, postWord),
        body: t('x_helpCsvBody', count, postWord),
      };
    }
    if (kind === 'json') {
      return {
        title: t('x_helpJsonTitle', count, postWord),
        body: t('x_helpJsonBody', count, postWord),
      };
    }
    if (kind === 'md') {
      return {
        title: t('x_helpMdTitle', count, postWord),
        body: t('x_helpMdBody', count, postWord),
      };
    }
    if (kind === 'collect') {
      const targetTxt = collectTargetCount > 0 ? t('x_helpTargetLatest', collectTargetCount) : t('x_helpTargetAll');
      return {
        title: collectTargetCount > 0 ? t('x_helpCollectTitleLatest', collectTargetCount) : t('x_helpCollectTitleAll'),
        body: t('x_helpCollectBody', targetTxt),
      };
    }
    if (kind === 'visible') {
      return {
        title: t('x_helpVisibleTitle'),
        body: t('x_helpVisibleBody'),
      };
    }
    return {
      title: count ? t('x_helpReadyTitle', count, postWord) : t('x_helpStartTitle'),
      body: t('x_helpDefaultBody'),
    };
  }

  // Pushes the current help text into the bar.
  function updateExportHelpUI() {
    if (!helpTitleEl || !helpBodyEl) return;
    const info = getExportHelpInfo(hoveredExportKind);
    helpTitleEl.textContent = info.title;
    helpBodyEl.textContent = info.body;
  }

  // The floating button, in its normal or tucked-away form.
  function renderLauncher() {
    if (!launcher) return;
    launcher.replaceChildren();
    launcher.classList.toggle('x-bm-collapsed', btnHidden);

    if (btnHidden) {
      const tab = el('button', 'x-bm-tab-btn', 'BM');
      tab.type = 'button';
      tab.title = t('x_openTitle');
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
    const openBtn = el('button', 'x-bm-open-btn', t('x_exportBookmarks'));
    openBtn.type = 'button';
    openBtn.onclick = () => openModal();

    const hideBtn = el('button', 'x-bm-hide-btn', '×');
    hideBtn.type = 'button';
    hideBtn.title = t('x_collapseTitle');
    hideBtn.setAttribute('aria-label', t('x_collapseTitle'));
    hideBtn.onclick = (e) => {
      e.stopPropagation();
      btnHidden = true;
      writePref(STORAGE_KEYS.btnHidden, true);
      renderLauncher();
    };

    pill.append(openBtn, hideBtn);
    launcher.appendChild(pill);
  }

  // Ko-fi card the first time; after it is dismissed, a single discreet line.
  function renderFooter() {
    if (!footerArea) return;
    footerArea.replaceChildren();

    if (!kofiDismissed) {
      const card = el('div', 'x-bm-kofi-card');
      const textBox = el('div', 'x-bm-kofi-text');
      textBox.appendChild(el('span', 'x-bm-kofi-title', t('x_kofiTitle')));
      textBox.appendChild(
        el('span', '', t('x_kofiText'))
      );
      const actions = el('div', 'x-bm-kofi-actions');
      const link = el('a', 'x-bm-kofi-link', t('x_kofiSupport'));
      link.href = KOFI_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      const dismiss = el('button', 'x-bm-kofi-dismiss', '✕');
      dismiss.type = 'button';
      dismiss.title = t('x_kofiDismiss');
      dismiss.setAttribute('aria-label', t('x_kofiDismiss'));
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
      mini.appendChild(el('span', '', t('x_localNote')));
      const supportLink = el('a', '', t('x_kofiSupportMini'));
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.appendChild(supportLink);
      footerArea.appendChild(mini);
    }
  }

  // Applies the media filter, the search words (all must match) and the chosen sort.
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

  // Enables or disables buttons and refreshes the status line.
  function updateControlsState() {
    const filtered = getFilteredAndSorted();
    collectBtn.disabled = isSyncing || !isBookmarksRoute();
    captureVisibleBtn.disabled = isSyncing || !isBookmarksRoute();
    clearBtn.disabled = isSyncing || bookmarks.length === 0;
    const noExport = filtered.length === 0;
    csvBtn.disabled = noExport;
    jsonBtn.disabled = noExport;
    mdBtn.disabled = noExport;
    statusEl.textContent = statusMessage + (bookmarks.length ? t('x_showing', filtered.length, bookmarks.length) : '');
    updateExportHelpUI();
  }

  // Draws the cards. Only the first batch is rendered; the rest waits behind "Show more",
  // because thousands of DOM nodes make any browser sigh.
  function renderList() {
    if (!bodyArea) return;
    bodyArea.replaceChildren();
    updateControlsState();

    const filtered = getFilteredAndSorted();
    if (!bookmarks.length) {
      bodyArea.appendChild(
        el('div', 'x-bm-empty', t('x_emptyNone'))
      );
      return;
    }
    if (!filtered.length) {
      bodyArea.appendChild(el('div', 'x-bm-empty', t('x_emptyNoMatch')));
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
      head.append(who, el('span', 'x-bm-badge', mediaLabel(b.mediaType)));

      const textEl = el('div', 'x-bm-text', b.text || t('x_noText'));

      const foot = el('div', 'x-bm-card-foot');
      const stats = el(
        'span',
        '',
        `♥ ${formatNumber(b.likes)}  ·  ↻ ${formatNumber(b.reposts)}  ·  💬 ${formatNumber(b.replies)}${b.views ? '  ·  👁 ' + formatNumber(b.views) : ''}`
      );

      const actions = el('div', 'x-bm-card-actions');
      const copyTxtBtn = el('button', 'x-bm-mini-btn', t('x_copyText'));
      copyTxtBtn.type = 'button';
      copyTxtBtn.onclick = async () => {
        const ok = await copyToClipboard(b.text || b.url);
        copyTxtBtn.textContent = ok ? t('x_copied') : t('x_failed');
        setTimeout(() => { copyTxtBtn.textContent = t('x_copyText'); }, 1200);
      };

      const copyLinkBtn = el('button', 'x-bm-mini-btn', t('x_copyLink'));
      copyLinkBtn.type = 'button';
      copyLinkBtn.onclick = async () => {
        const ok = await copyToClipboard(b.url);
        copyLinkBtn.textContent = ok ? t('x_copied') : t('x_failed');
        setTimeout(() => { copyLinkBtn.textContent = t('x_copyLink'); }, 1200);
      };

      const openLink = el('a', 'x-bm-mini-btn', t('x_open'));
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
      const moreBtn = el('button', 'x-bm-btn', t('x_showMore', filtered.length - renderLimit));
      moreBtn.type = 'button';
      moreBtn.onclick = () => {
        renderLimit += 100;
        renderList();
      };
      moreWrap.appendChild(moreBtn);
      bodyArea.appendChild(moreWrap);
    }
  }

  // The slim progress bar at the bottom of the page while auto-scroll works.
  function ensureLiveBar() {
    if (liveBar) return;
    liveBar = el('div');
    liveBar.id = 'x-bm-livebar';
    liveBarText = el('span', '', t('x_liveCollecting'));
    const stopBtn = el('button', 'x-bm-live-stop', t('x_liveStop'));
    stopBtn.type = 'button';
    stopBtn.onclick = () => { stopRequested = true; };
    liveBar.append(el('span', 'x-bm-live-dot'), liveBarText, stopBtn);
    document.body.appendChild(liveBar);
  }

  // The main trick: scroll X by itself and collect posts as they appear.
  // It starts at the top, stops on its own after several rounds with nothing new, when the requested
  // number is reached, when you press Stop, or when you leave the bookmarks page (so it never
  // harvests the Home timeline by accident).
  async function runAutoScrollCollect() {
    if (isSyncing || !isBookmarksRoute()) return;
    isSyncing = true;
    stopRequested = false;

    // Collapse modal into slim bottom progress bar so X scrolls & loads natively at full speed
    closeModal();
    ensureLiveBar();
    liveBar.classList.add('x-bm-active');

    // Always sync target with the live input value before starting (guards autofill/restore).
    if (limitInput) {
      const trimmed = limitInput.value.trim();
      const parsed = parseInt(trimmed, 10);
      collectTargetCount = (trimmed && Number.isFinite(parsed) && parsed > 0) ? parsed : 0;
    }

    refreshCacheOwner();
    // "Latest N" starts from the top and counts only this run; "All" keeps adding to the cache
    const goal = collectTargetCount > 0 ? collectTargetCount : 0;
    const cached = bookmarks.slice();
    const map = goal > 0 ? new Map() : new Map(bookmarks.map((b) => [b.id, b]));
    const nextOrderRef = { value: goal > 0 ? 0 : bookmarks.length };
    let idleRounds = 0;
    let noAddedRounds = 0;
    let rounds = 0;
    let leftPage = false;
    let cacheOk = true;

    const updateLiveBar = () => {
      const collected = goal > 0 ? Math.min(map.size, goal) : bookmarks.length;
      liveBarText.textContent = goal > 0
        ? t('x_liveLatest', goal, collected)
        : t('x_liveAll', collected);
    };

    const mergeRun = () => {
      const sorted = Array.from(map.values()).sort((a, b) => a.order - b.order);
      const run = goal > 0 ? sorted.slice(0, goal) : sorted;
      if (goal > 0) {
        const ids = new Set(run.map((b) => b.id));
        bookmarks = run.concat(cached.filter((b) => !ids.has(b.id))).map((b, i) => ({ ...b, order: i }));
      } else {
        bookmarks = run;
      }
    };

    try {
      updateLiveBar();
      window.scrollTo(0, 0);
      await sleep(1000);
      while (!stopRequested && idleRounds < 8 && noAddedRounds < 10) {
        if (!isBookmarksRoute()) { leftPage = true; break; }
        const added = parseVisibleTweetsFromDom(map, nextOrderRef, goal > 0 ? goal : Infinity);
        if (added > 0) {
          mergeRun();
          noAddedRounds = 0;
          if (rounds % 10 === 0) cacheOk = saveCachedBookmarks(bookmarks) && cacheOk;
        } else {
          noAddedRounds++;
        }
        rounds++;
        updateLiveBar();

        const collected = goal > 0 ? map.size : bookmarks.length;
        if (goal > 0 && collected >= goal) {
          break;
        }

        const beforeY = window.scrollY;
        // One jump, not a glide: a smooth scroll makes X repaint its whole timeline dozens of times per step.
        window.scrollBy({ top: Math.max(760, Math.round(window.innerHeight * 0.85)), behavior: 'instant' });
        await sleep(1300);
        if (added === 0 && window.scrollY === beforeY) idleRounds++;
        else idleRounds = 0;
      }
      cacheOk = saveCachedBookmarks(bookmarks) && cacheOk;
      if (leftPage) {
        statusMessage = t('x_statusLeftPage', bookmarks.length);
      } else if (stopRequested) {
        statusMessage = t('x_statusStopped', bookmarks.length);
      } else if (goal > 0 && map.size === 0) {
        statusMessage = t('x_statusNoneFound');
      } else if (goal > 0) {
        statusMessage = t('x_statusDone', goal, bookmarks.length);
      } else {
        statusMessage = t('x_statusFinished', bookmarks.length);
      }
      if (!cacheOk) {
        statusMessage += ' ' + t('x_cacheFull');
      }
    } finally {
      isSyncing = false;
      stopRequested = false;
      if (liveBar) liveBar.classList.remove('x-bm-active');
      openModal();
    }
  }

  // Remembers each button's real label while it is showing a temporary one, so two quick clicks
  // cannot leave it stuck on "Saved" forever.
  const flashState = new WeakMap();

  // Shows a short confirmation on a button, then puts the original label back.
  function flashButton(btn, label) {
    const prev = flashState.get(btn);
    const orig = prev ? prev.orig : btn.textContent;
    if (prev) clearTimeout(prev.timer);
    btn.textContent = label;
    const timer = setTimeout(() => {
      btn.textContent = orig;
      flashState.delete(btn);
    }, 1400);
    flashState.set(btn, { orig, timer });
  }

  // Builds the main window once; after that it is only hidden and shown.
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
    modal.setAttribute('aria-label', t('x_name'));

    const header = el('div', 'x-bm-header');
    const titleBox = el('div');
    titleBox.appendChild(el('h2', 'x-bm-title', t('x_name')));
    titleBox.appendChild(el('div', 'x-bm-subtitle', t('x_subtitle')));
    const closeBtn = el('button', 'x-bm-close', '✕');
    closeBtn.type = 'button';
    closeBtn.title = t('x_close');
    closeBtn.setAttribute('aria-label', t('x_close'));
    closeBtn.onclick = () => closeModal();
    header.append(titleBox, closeBtn);

    const controls = el('div', 'x-bm-controls');
    searchInput = el('input', 'x-bm-search');
    searchInput.type = 'search';
    searchInput.placeholder = t('x_searchPlaceholder');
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
      const label = t(FILTER_LABEL_KEYS[kind]);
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
      ['order', t('x_sortOrder')],
      ['newest', t('x_sortNewest')],
      ['oldest', t('x_sortOldest')],
      ['likes', t('x_sortLikes')],
      ['reposts', t('x_sortReposts')],
      ['views', t('x_sortViews')],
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
    limitWrap.title = t('x_limitTitle');
    limitWrap.appendChild(el('span', 'x-bm-limit-label', t('x_limitLabel')));
    limitInput = el('input', 'x-bm-limit-input');
    limitInput.type = 'number';
    limitInput.min = '1';
    limitInput.max = '5000';
    limitInput.placeholder = t('x_limitPlaceholder');
    limitInput.oninput = () => {
      const v = parseInt(limitInput.value, 10);
      collectTargetCount = Number.isFinite(v) && v > 0 ? v : 0;
      collectBtn.textContent = collectTargetCount > 0
        ? t('x_collectLatest', collectTargetCount)
        : t('x_collectAll');
      updateExportHelpUI();
    };
    limitWrap.appendChild(limitInput);

    collectBtn = el('button', 'x-bm-btn x-bm-btn-primary', t('x_collectAll'));
    collectBtn.type = 'button';
    collectBtn.onclick = () => runAutoScrollCollect();

    captureVisibleBtn = el('button', 'x-bm-btn', t('x_captureVisible'));
    captureVisibleBtn.type = 'button';
    captureVisibleBtn.onclick = () => {
      const added = harvestVisibleNow(false);
      if (added === 0) statusMessage = t('x_statusAllCaptured', bookmarks.length);
      renderList();
    };

    csvBtn = el('button', 'x-bm-btn', 'CSV');
    csvBtn.type = 'button';
    csvBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`x-bookmarks-${new Date().toISOString().slice(0, 10)}.csv`, buildCsv(list), 'text/csv;charset=utf-8');
      flashButton(csvBtn, t('x_saved'));
    };

    jsonBtn = el('button', 'x-bm-btn', 'JSON');
    jsonBtn.type = 'button';
    jsonBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`x-bookmarks-${new Date().toISOString().slice(0, 10)}.json`, buildJson(list), 'application/json;charset=utf-8');
      flashButton(jsonBtn, t('x_saved'));
    };

    mdBtn = el('button', 'x-bm-btn', 'Markdown');
    mdBtn.type = 'button';
    mdBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`x-bookmarks-${new Date().toISOString().slice(0, 10)}.md`, buildMarkdown(list), 'text/markdown;charset=utf-8');
      flashButton(mdBtn, t('x_saved'));
    };

    clearBtn = el('button', 'x-bm-btn', t('x_clear'));
    clearBtn.type = 'button';
    clearBtn.title = t('x_clearTitle');
    clearBtn.onclick = () => {
      bookmarks = [];
      clearCachedBookmarks();
      statusMessage = t('x_statusCleared');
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

  // Shows the window, picking up whatever is on screen first.
  function openModal() {
    if (!isSyncing) refreshCacheOwner();
    buildModal();
    if (isBookmarksRoute()) {
      harvestVisibleNow(false);
    }
    backdrop.classList.add('x-bm-open');
    renderList();
    setTimeout(() => { if (searchInput) searchInput.focus(); }, 60);
  }

  // Hides the window. Nothing is destroyed, the data stays.
  function closeModal() {
    if (backdrop) backdrop.classList.remove('x-bm-open');
  }

  // Tries to put an Export button inside X's own header. X rearranges that header now and then,
  // so if the spot cannot be found the floating button takes over.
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
      btn = el('button', 'x-bm-header-btn', t('x_export'));
      btn.id = 'x-bm-native-header-btn';
      btn.type = 'button';
      btn.title = t('x_headerBtnTitle');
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

  // X is a single-page app and never really reloads, so this runs on a timer and after navigation
  // to notice where we are.
  function syncRoute() {
    if (document.hidden) return;
    if (!isSyncing) refreshCacheOwner();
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

  // Answers the toolbar icon: open the window, or explain where to go first.
  function registerToolbarListener() {
    const api = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);
    if (!api || !api.runtime || !api.runtime.onMessage) return;
    // Chromium listeners answer through sendResponse; the Promise style is Firefox only.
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
        reason: t('x_openFirst'),
      });
      return false;
    });
  }

  // Start-up: styles, floating button, toolbar listener, then keep an eye on the route.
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
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
  // You read the whole file. That deserves a coffee, and the Ko-fi link above is right there.

})();
