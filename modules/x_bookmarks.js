(() => {
  // Everything lives in one function scope, so X's own scripts never see our variables
  // and we never trip over theirs. It is the polite way to be a guest on someone else's page.
  'use strict';

  // Injected twice? Then the second copy leaves quietly. Two exporters would just argue.
  if (window.__X_BOOKMARKS_EXPORTER_LOADED__) return;
  window.__X_BOOKMARKS_EXPORTER_LOADED__ = true;

  // The tip jar. It opens in a new tab and never follows you around.
  const KOFI_URL = 'https://ko-fi.com/saudalabs';
  // A link ending in #saudalabs-export opens our window as soon as the page is ready. Read now, before X rewrites the address.
  const OPEN_FLAG = 'saudalabs-export';
  const openOnStart = location.hash === `#${OPEN_FLAG}`;
  // localStorage keys. The bookmark cache gets the account handle appended, so two accounts
  // on the same browser do not end up sharing a shelf.
  const STORAGE_KEYS = {
    btnHidden: 'x_bm_btn_hidden',
    kofiDismissed: 'x_bm_kofi_dismissed',
    cache: 'x_bm_local_cache_v1',
    scrollSpeed: 'x_bm_scroll_speed',
    includeReposts: 'x_bm_include_reposts',
    btnOff: 'x_bm_btn_off',
  };

  // Adaptive auto-scroll speed presets (ms). Fast is default: ~4-5x quicker than fixed 1300ms sleeps.
  const SCROLL_SPEEDS = {
    normal: { minWait: 420, maxWait: 1600, settleWait: 160, stepFactor: 0.85, initWait: 500 },
    fast: { minWait: 150, maxWait: 1200, settleWait: 70, stepFactor: 0.90, initWait: 250 },
    turbo: { minWait: 70, maxWait: 950, settleWait: 35, stepFactor: 0.92, initWait: 150 },
  };

  // Poor man's pause button for the scroll loop.
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Same questions as the browser's i18n, but it also knows the language chosen in the footer (idioma.js)
  const i18nApi = globalThis.SAUDALABS_I18N;

  // Translated text; a missing key shows up as itself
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

  const extApi = typeof browser !== 'undefined' ? browser : (typeof chrome !== 'undefined' ? chrome : null);

  // ---------- Which collection are we looking at? ----------
  // Two kinds: your saved items (one list per account) and the posts of one person (one list per handle).
  const NOT_PROFILES = new Set(['home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings', 'compose', 'jobs', 'login', 'logout', 'signup', 'tos', 'privacy', 'about', 'intent', 'share', 'hashtag', 'account', 'download']);

  // Supports both classic /i/bookmarks AND X's unified /i/history (Saved Items / Bookmarks / Likes)
  function isBookmarksRoute() {
    return /^\/i\/(bookmarks|history)(\/|$)/i.test(location.pathname);
  }

  // The person whose posts are on screen: a profile page, or a search such as "from:someone until:2024-01-01"
  function profileOnScreen() {
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})(?:\/(?:with_replies|reposts|media|highlights|articles))?\/?$/);
    if (m && !NOT_PROFILES.has(m[1].toLowerCase())) return m[1].toLowerCase();
    if (/^\/search\/?$/.test(location.pathname)) {
      const q = new URLSearchParams(location.search).get('q') || '';
      const from = q.match(/(?:^|\s)from:@?([A-Za-z0-9_]{1,15})(?=\s|$)/i);
      if (from) return from[1].toLowerCase();
    }
    return null;
  }

  // Describes the collection for the current page, or null when there is nothing to collect here.
  // `key` is null while we do not know which account is logged in; the list then lives in memory only.
  function routeSource() {
    if (isBookmarksRoute()) {
      const account = detectAccountHandle();
      return { type: 'bookmarks', handle: account, key: account ? `xbm:${account}` : null };
    }
    const who = profileOnScreen();
    return who ? { type: 'profile', handle: who, key: `xposts:${who}` } : null;
  }

  // X shows the profile link in its side navigation; its href is the logged-in handle.
  function detectAccountHandle() {
    const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')
      || Array.from(document.querySelectorAll('nav a[href^="/"]')).find((n) => /^(profile|perfil|profil|profilo)$/i.test((n.getAttribute('aria-label') || n.textContent || '').trim()));
    const m = a && (a.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]+)\/?$/);
    return m ? m[1].toLowerCase() : null;
  }

  // ---------- Saved lists ----------
  // They live in the extension's own storage: X cannot read them, and they do not compete with X for space.
  // Rebuilds the fields we do not store, and refuses links that do not point to X.
  function reviveList(list) {
    if (!Array.isArray(list)) return [];
    return list.filter((b) => b && b.id && /^https:\/\/(?:x|twitter)\.com\//.test(b.url || '')).map((b, idx) => {
      const images = Array.isArray(b.images) ? b.images : (b.thumb && b.mediaType === 'Photo' ? [b.thumb] : []);
      const links = (Array.isArray(b.links) ? b.links : []).filter((l) => /^https?:\/\//i.test(l));
      return {
        ...b,
        ts: b.ts || snowflakeToTimestamp(b.id),
        images,
        videos: (Array.isArray(b.videos) ? b.videos : []).filter((v) => /^https:\/\/video\.twimg\.com\//.test(v)),
        links,
        order: typeof b.order === 'number' ? b.order : idx,
        searchText: normalizeSearch(`${b.text || ''} ${b.authorName || ''} ${b.handle || ''} ${links.join(' ')}`),
      };
    });
  }

  async function loadList(src) {
    if (!src || !src.key) return [];
    try {
      const got = await extApi.storage.local.get(src.key);
      if (got && got[src.key]) return reviveList(got[src.key]);
      if (src.type !== 'bookmarks') return [];
      // Versions up to 1.0.2 kept this list in X's own localStorage. Move it once.
      for (const oldKey of [`${STORAGE_KEYS.cache}:${src.handle}`, STORAGE_KEYS.cache]) {
        const raw = localStorage.getItem(oldKey);
        if (!raw) continue;
        const list = reviveList(JSON.parse(raw));
        if (await saveList(src, list)) localStorage.removeItem(oldKey);
        return list;
      }
    } catch (_) {}
    return [];
  }

  // Resolves to true only when the whole list was stored
  async function saveList(src, list) {
    if (!src || !src.key) return false;
    try {
      await extApi.storage.local.set({ [src.key]: list.map(({ searchText, ...rest }) => rest) });
      return true;
    } catch (_) {
      return false;
    }
  }

  // Saving rewrites the whole list, so while you scroll we save every few seconds instead of after every post.
  let saveTimer = null;
  let dirty = false;
  function saveSoon() {
    dirty = true;
    if (!saveTimer) saveTimer = setTimeout(saveNow, 6000);
  }

  // Writes whatever is still waiting. Also called when you leave the page.
  async function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty) return true;
    dirty = false;
    return saveList(source, bookmarks);
  }

  // Remembers that a list was already collected once, so "Only what is new" makes sense for it.
  async function wasCollected(src) {
    try { return Boolean(src.key && (await extApi.storage.local.get(`${src.key}:ran`))[`${src.key}:ran`]); } catch (_) { return false; }
  }

  async function forgetList(src) {
    clearTimeout(saveTimer); // or the list would rise from the dead six seconds later
    saveTimer = null;
    dirty = false;
    try { if (src && src.key) await extApi.storage.local.remove([src.key, `${src.key}:ran`]); } catch (_) {}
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

  // Fallback creation timestamp decoded directly from X's 64-bit Snowflake post ID.
  // Used only when <time datetime> is absent or stripped from the DOM.
  function snowflakeToTimestamp(id) {
    try {
      const n = BigInt(String(id || '').trim());
      if (n > 4194304n) {
        const ts = Number((n >> 22n) + 1288834974657n);
        if (ts > 1288834974657 && ts < Date.now() + 86400000 * 365) return ts;
      }
    } catch (_) {}
    return 0;
  }

  // Ignores avatars, banners, emoji sprites, hashflags, and inline SVG/data URIs.
  function isIgnorableImageUrl(rawUrl) {
    if (!rawUrl || /^(?:data|blob):/i.test(rawUrl)) return true;
    return /\/(?:profile_images|profile_banners|emoji|hashflags)\b/i.test(rawUrl)
      || /abs(?:-0)?\.twimg\.com\/(?:emoji|responsive-web|images)/i.test(rawUrl);
  }

  // Normalizes pbs.twimg.com/media/... URLs to high quality (name=large) without breaking other hosts.
  function normalizeTwitterImageUrl(rawUrl, quality = 'large') {
    if (!rawUrl || isIgnorableImageUrl(rawUrl)) return '';
    try {
      const u = new URL(rawUrl, location.origin);
      if (!/^https?:$/i.test(u.protocol)) return '';
      if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
        u.pathname = u.pathname.replace(/:(thumb|small|medium|large|orig|\d+x\d+)$/i, '');
        if (!u.searchParams.has('format') && !/\.(?:jpe?g|png|webp|gif)$/i.test(u.pathname)) {
          u.searchParams.set('format', 'jpg');
        }
        u.searchParams.set('name', quality);
      }
      return u.toString();
    } catch (_) {
      return '';
    }
  }

  // Canonical key so the same image at different ?name= sizes is never listed twice.
  function imageDedupKey(url) {
    try {
      const u = new URL(url);
      u.searchParams.delete('name');
      return u.toString();
    } catch (_) {
      return url;
    }
  }

  // Pure-JS Store (no-compression) ZIP builder with CRC-32 so exported images pack 100% locally.
  const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZipBlob(entries) {
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

    const localParts = [];
    const centralParts = [];
    let offset = 0;
    let centralSize = 0;

    for (const entry of entries) {
      const nameBytes = enc.encode(entry.name);
      const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
      const crc = crc32(data);

      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lv.setUint16(8, 0, true);      // Store (no compression)
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      localParts.push(local, data);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);

      centralParts.push(central);
      offset += local.length + data.length;
      centralSize += central.length;
    }

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
  }

  // Stops spreadsheets from running post text or names that start with = + - @ as formulas
  function csvText(value) {
    const str = String(value ?? '');
    return /^[=+\-@\t\r]/.test(str) ? "'" + str : str;
  }

  // Quotes a cell only when it has to (commas, quotes, line breaks).
  function csvCell(value) {
    const str = String(value ?? '');
    if (/[",;\r\n]/.test(str)) {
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

  // Saves text or binary Blob as a file without a server: a temporary link, one click, then clean up.
  function downloadBlob(filename, contentOrBlob, mimeType) {
    const blob = contentOrBlob instanceof Blob
      ? contentOrBlob
      : new Blob([contentOrBlob], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000); // the browser may still be asking where to save it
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
  // and enriches any previously incomplete entries while preserving saved order.
  function parseStatusLinkEl(a) {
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
  }

  function isInsideNestedQuote(node, root) {
    let cur = node && node.parentElement;
    while (cur && cur !== root) {
      if (
        cur.matches('[data-testid="quoteTweet"], article, [role="article"]')
        || (cur.matches('div[role="link"]') && cur.querySelector('[data-testid="User-Name"], time, a[href*="/status/"]'))
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function parseAriaMetric(label) {
    if (!label) return 0;
    const m = String(label).match(/(\d[\d.,]*(?:\s*(?:milh(?:ão|ões)|bilh(?:ão|ões)|mil|mio|mi|bi|[kmb])(?![a-zà-ú]))?)/i);
    return m ? parseCompactCount(m[1]) : parseCompactCount(label);
  }

  // X is moving to a new page format, one screen at a time, so both are read here:
  //   old: data-testid="tweetText", <time datetime>...
  //   new: ids that end in -author, -time, -text, -counts and -social, and no exact date (the post id has it).
  function extractTweetFromScope(scope, art) {
    const own = (sel) => Array.from(scope.querySelectorAll(sel)).find((n) => !isInsideNestedQuote(n, scope)) || null;
    const newTime = own('a[id$="-time"][href*="/status/"]');
    const timeEl = Array.from(scope.querySelectorAll('time')).find((n) => !isInsideNestedQuote(n, scope)) || scope.querySelector('time');

    // Prefer the link wrapping <time>, then any non-card, non-quote status link.
    let parsedLink = timeEl ? parseStatusLinkEl(timeEl.closest('a')) : parseStatusLinkEl(newTime);
    if (!parsedLink) {
      const links = Array.from(scope.querySelectorAll('a[href*="/status/"]'));
      for (const a of links) {
        if (a.closest('[data-testid="card.wrapper"]')) continue;
        if (isInsideNestedQuote(a, scope)) continue;
        const hit = parseStatusLinkEl(a);
        if (hit) { parsedLink = hit; break; }
      }
      if (!parsedLink) {
        for (const a of links) {
          if (a.closest('[data-testid="card.wrapper"]')) continue;
          const hit = parseStatusLinkEl(a);
          if (hit) { parsedLink = hit; break; }
        }
      }
    }
    if (!parsedLink) return null;

    let handleRaw = parsedLink.handle;
    const id = parsedLink.id;

    // Author & handle (primary User-Name testid, then profile link fallback)
    const userNameBlock = Array.from(scope.querySelectorAll('[data-testid="User-Name"], [data-testid="UserName"]'))
      .find((n) => !isInsideNestedQuote(n, scope)) || null;
    let authorName = '';
    if (userNameBlock) {
      const spans = Array.from(userNameBlock.querySelectorAll('span'))
        .map((s) => nodeText(s).trim())
        .filter((s) => s && s !== '·');
      const handleSpan = spans.find((s) => /^@[A-Za-z0-9_]+$/.test(s));
      if (handleRaw === 'i' && handleSpan) handleRaw = handleSpan.slice(1);
      const display = spans.find((s) => !s.startsWith('@'));
      if (display) authorName = display;
    }
    const newAuthor = own('[id$="-author"]');
    if (!authorName && newAuthor) {
      const name = newAuthor.querySelector('a[href^="/"] [dir="auto"]');
      if (name) authorName = nodeText(name).trim();
      const at = nodeText(newAuthor).match(/@([A-Za-z0-9_]{1,15})/);
      if (handleRaw === 'i' && at) handleRaw = at[1];
    }
    if (!authorName) {
      const profileLinks = Array.from(scope.querySelectorAll('a[href^="/"]')).filter((a) => {
        if (isInsideNestedQuote(a, scope)) return false;
        const href = (a.getAttribute('href') || '').split('?')[0];
        if (!/^\/[A-Za-z0-9_]{1,30}\/?$/.test(href)) return false;
        const slug = href.replace(/\//g, '').toLowerCase();
        if (['home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings', 'compose'].includes(slug)) return false;
        return handleRaw === 'i' || slug === handleRaw.toLowerCase();
      });
      for (const pl of profileLinks) {
        if (handleRaw === 'i') {
          const slug = (pl.getAttribute('href') || '').replace(/\//g, '');
          if (slug) handleRaw = slug;
        }
        const txt = nodeText(pl).trim();
        if (txt && !txt.startsWith('@')) {
          authorName = txt;
          break;
        }
      }
    }
    if (!authorName) authorName = handleRaw;

    // Text extraction: tweetText -> noteTweet / X Article -> [dir="auto"][lang] -> filtered [dir="auto"]
    const isIgnoredTextNode = (node) => Boolean(
      node.closest('[data-testid="User-Name"], [data-testid="UserName"], [data-testid="card.wrapper"], [data-testid="socialContext"], [role="group"], button, time')
    );

    const primaryTextNodes = Array.from(scope.querySelectorAll('[data-testid="tweetText"], [data-testid="noteTweetText"], span[id$="-text"]'))
      .filter((n) => !isInsideNestedQuote(n, scope));
    let textParts = primaryTextNodes.map((n) => nodeText(n).trim()).filter(Boolean);

    if (!textParts.length) {
      const articleNodes = Array.from(scope.querySelectorAll('[data-testid="article-title"], [data-testid="twitterArticleReadView"]'))
        .filter((n) => !isInsideNestedQuote(n, scope));
      textParts = articleNodes.map((n) => nodeText(n).trim()).filter(Boolean);
    }

    if (!textParts.length) {
      const langNodes = Array.from(scope.querySelectorAll('[dir="auto"][lang], div[lang], span[lang]'))
        .filter((n) => !isInsideNestedQuote(n, scope) && !isIgnoredTextNode(n))
        .filter((n) => !n.parentElement || !n.parentElement.closest('[dir="auto"][lang], div[lang], span[lang]'));
      textParts = langNodes.map((n) => nodeText(n).trim()).filter(Boolean);
    }

    if (!textParts.length) {
      const uiNoise = /^(?:show more|mostrar mais|translate post|traduzir post|ad|promoted|patrocinado|reposted|republicou|bookmark|salvo)$/i;
      const autoNodes = Array.from(scope.querySelectorAll('[dir="auto"]'))
        .filter((n) => !isInsideNestedQuote(n, scope) && !isIgnoredTextNode(n))
        .filter((n) => !n.closest('a[href*="/status/"]'))
        .filter((n) => !n.parentElement || !n.parentElement.closest('[dir="auto"]'));
      const seenTxt = new Set();
      for (const n of autoNodes) {
        const s = nodeText(n).trim();
        if (!s || s === authorName || s === `@${handleRaw}` || /^@[A-Za-z0-9_]+$/.test(s)) continue;
        if (uiNoise.test(s) || /^[\d.,]+\s*(?:[kmb]|mil|mi|bi)?$/i.test(s)) continue;
        if (!seenTxt.has(s)) {
          seenTxt.add(s);
          textParts.push(s);
        }
      }
    }

    // Quoted tweet snippet (if present)
    const quoteTextNode = Array.from(scope.querySelectorAll('[data-testid="tweetText"]'))
      .find((n) => isInsideNestedQuote(n, scope)) || scope.querySelector('article article [lang], div[role="link"] article [lang]');
    let text = textParts.join('\n').trim();
    if (quoteTextNode) {
      const qTxt = nodeText(quoteTextNode).trim();
      if (qTxt && !text.includes(qTxt)) {
        const qContainer = quoteTextNode.closest('[data-testid="quoteTweet"], div[role="link"][tabindex="0"], article') || quoteTextNode.parentElement;
        const qAuthor = qContainer && qContainer.querySelector('[data-testid="User-Name"] span');
        const qAvatar = qContainer && qContainer.querySelector('img[alt^="@"]');
        const qWho = qAuthor ? nodeText(qAuthor).trim() : (qAvatar ? qAvatar.alt : '');
        const quoteLine = `> ${qWho ? qWho + ': ' : ''}${qTxt}`;
        text = text ? `${text}\n\n${quoteLine}` : quoteLine;
      }
    }

    // Timestamp: <time datetime> -> <time> text -> status link aria/text -> Snowflake ID fallback
    let ts = 0;
    if (timeEl) {
      const iso = timeEl.getAttribute('datetime') || '';
      ts = (iso && Date.parse(iso)) || Date.parse(nodeText(timeEl).trim()) || 0;
    }
    if (!ts && parsedLink.a) {
      const linkAria = parsedLink.a.getAttribute('aria-label') || '';
      const parsedAria = Date.parse(linkAria);
      if (parsedAria && !Number.isNaN(parsedAria)) ts = parsedAria;
    }
    if (!ts) ts = snowflakeToTimestamp(id);

    // Media & Images (multi-image support, normalized to name=large, excluding avatars & emojis)
    const hasVideo = Boolean(scope.querySelector('[data-testid="videoPlayer"], [data-testid="videoComponent"], video'));
    const images = [];
    const seenImgKeys = new Set();
    const addImage = (rawSrc) => {
      const norm = normalizeTwitterImageUrl(rawSrc, 'large');
      if (!norm) return;
      const key = imageDedupKey(norm);
      if (seenImgKeys.has(key)) return;
      seenImgKeys.add(key);
      images.push(norm);
    };

    const allImgs = Array.from(scope.querySelectorAll('img')).filter((img) => {
      if (img.closest('[data-testid="Tweet-User-Avatar"], [data-testid^="UserAvatar"], [data-post-avatar]')) return false;
      // The still frame of a video is not a photo
      if (img.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"], [aria-label="Video"], [aria-label="Vídeo"]') || /^v[ií]deo\b/i.test(img.alt)) return false;
      return true;
    });

    // Pass 1: explicit tweet photos (main post first)
    for (const img of allImgs) {
      if (isInsideNestedQuote(img, scope)) continue;
      const src = img.currentSrc || img.getAttribute('src') || '';
      const inPhotoBox = Boolean(img.closest('[data-testid="tweetPhoto"], [data-testid="swipe-to-dismiss"], a[href*="/photo/"]'));
      const isTweetMedia = /pbs\.twimg\.com\/media\//i.test(src);
      if (inPhotoBox || isTweetMedia) addImage(src);
    }

    // Pass 2: fallback to quoted media or card thumbnail only for preview thumb
    let cardThumb = '';
    for (const img of allImgs) {
      const src = img.currentSrc || img.getAttribute('src') || '';
      const norm = normalizeTwitterImageUrl(src, 'large');
      if (!norm) continue;
      if (/pbs\.twimg\.com\/media\//i.test(norm) && !images.length) {
        addImage(norm);
      } else if (!cardThumb && /pbs\.twimg\.com\/(?:tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img)\//i.test(norm)) {
        cardThumb = norm;
      }
    }

    // Links (expanded from text + cards + external links in scope)
    const links = [];
    const addLink = (raw) => {
      if (!raw || !/^https?:\/\//i.test(raw)) return;
      if (!links.includes(raw)) links.push(raw);
    };
    for (const txtNode of primaryTextNodes) {
      txtNode.querySelectorAll('a[href^="http"]').forEach((a) => {
        const shown = /^https?:/i.test(a.title) ? a.title : (a.textContent || '').trim();
        addLink((/^https?:\/\//i.test(shown) && !shown.includes('…')) ? shown : a.href);
      });
    }
    const cardLink = scope.querySelector('[data-testid="card.wrapper"] a[href^="http"]');
    if (cardLink && cardLink.href) addLink(cardLink.href);
    if (!links.length) {
      scope.querySelectorAll('a[href^="http"]').forEach((a) => {
        if (isInsideNestedQuote(a, scope)) return;
        const href = a.href || '';
        if (/^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(href)) return;
        const shown = /^https?:/i.test(a.title) ? a.title : (a.textContent || '').trim();
        addLink((/^https?:\/\//i.test(shown) && !shown.includes('…')) ? shown : href);
      });
    }

    const videos = [];
    scope.querySelectorAll('video').forEach((v) => {
      const url = v.dataset.saudalabsMp4 || '';
      if (/^https:\/\/video\.twimg\.com\//.test(url) && !videos.includes(url)) videos.push(url);
    });

    let mediaType = 'Text';
    let thumb = '';
    if (hasVideo) {
      mediaType = 'Video';
      const poster = scope.querySelector('video');
      thumb = (poster && poster.getAttribute('poster')) || cardThumb || images[0] || '';
    } else if (images.length > 0) {
      mediaType = 'Photo';
      thumb = images[0];
    } else if (links.length > 0) {
      mediaType = 'Link';
      thumb = cardThumb;
    }

    // Metrics: primary testids, then localized aria-label fallback on action group
    const statText = (testid) => {
      const node = Array.from(scope.querySelectorAll(`[data-testid="${testid}"]`)).find((n) => !isInsideNestedQuote(n, scope));
      if (!node) return 0;
      const aria = node.getAttribute('aria-label') || '';
      return parseCompactCount(node.textContent) || parseAriaMetric(aria);
    };
    let likes = statText('like') || statText('unlike');
    let reposts = statText('retweet') || statText('unretweet');
    let replies = statText('reply');
    const viewsLink = Array.from(scope.querySelectorAll('a[href*="/analytics"]')).find((n) => !isInsideNestedQuote(n, scope));
    let views = viewsLink
      ? (parseCompactCount(viewsLink.textContent) || parseAriaMetric(viewsLink.getAttribute('aria-label')))
      : 0;

    const action = (name) => {
      const box = own(`[data-engagement-action="${name}"]`);
      const btn = box && (box.matches('button') ? box : box.querySelector('button'));
      return btn ? parseAriaMetric(btn.getAttribute('aria-label')) : 0;
    };
    likes = likes || action('like');
    reposts = reposts || action('retweet');
    replies = replies || action('reply');

    if (!likes || !reposts || !replies || !views) {
      scope.querySelectorAll('[role="group"] button[aria-label], [role="group"] a[aria-label]').forEach((node) => {
        if (isInsideNestedQuote(node, scope)) return;
        const aria = node.getAttribute('aria-label') || '';
        if (!aria) return;
        if (!likes && /\b(like|likes|curtida|curtidas|gostei|me gusta|j'aime)\b/i.test(aria)) {
          likes = parseCompactCount(node.textContent) || parseAriaMetric(aria);
        } else if (!reposts && /\b(repost|reposts|retweet|retweets|republica(?:ção|ções|do|dos)|repostar)\b/i.test(aria)) {
          reposts = parseCompactCount(node.textContent) || parseAriaMetric(aria);
        } else if (!replies && /\b(repl(?:y|ies)|resposta|respostas|responder)\b/i.test(aria)) {
          replies = parseCompactCount(node.textContent) || parseAriaMetric(aria);
        } else if (!views && /\b(view|views|visualiza(?:ção|ções)|exibi(?:ção|ções))\b/i.test(aria)) {
          views = parseCompactCount(node.textContent) || parseAriaMetric(aria);
        }
      });
    }

    return {
      id,
      handleRaw,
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
      images,
      videos,
      links,
      repost: false,
      truncated: Boolean(scope.querySelector('[data-testid="tweet-text-show-more-link"]')),
      hasTime: Boolean(timeEl || newTime), // ads have no date
      hasContext: Boolean(own('[data-testid="socialContext"], [id$="-social"]')), // "Ana reposted", "Pinned"
      isAd: Boolean(own('[id$="-promoted"]')),
      hasCoreMeta: Boolean(userNameBlock || newAuthor || textParts.length || timeEl),
    };
  }

  function mergeExtractedIntoItem(oldItem, fresh) {
    const cleanHandle = (fresh.handle || oldItem.handle || '').replace(/^@/, '');
    const betterAuthor = (fresh.authorName && fresh.authorName !== cleanHandle)
      ? fresh.authorName
      : (oldItem.authorName || fresh.authorName);
    const betterText = fresh.text && (!oldItem.text || fresh.text.length > oldItem.text.length)
      ? fresh.text
      : (oldItem.text || '');
    const betterImages = (fresh.images && fresh.images.length >= (oldItem.images ? oldItem.images.length : 0))
      ? fresh.images
      : (oldItem.images || []);
    const betterLinks = (fresh.links && fresh.links.length >= (oldItem.links ? oldItem.links.length : 0))
      ? fresh.links
      : (oldItem.links || []);
    const betterVideos = fresh.videos.length >= (oldItem.videos || []).length ? fresh.videos : oldItem.videos;
    const betterThumb = fresh.thumb || oldItem.thumb || betterImages[0] || '';
    const betterTs = fresh.ts || oldItem.ts || snowflakeToTimestamp(oldItem.id);
    const betterMedia = fresh.mediaType !== 'Text' ? fresh.mediaType : (betterImages.length ? 'Photo' : oldItem.mediaType);
    const betterHandle = oldItem.handle || fresh.handle;
    const betterUrl = (oldItem.url && !oldItem.url.includes('/i/web/status/')) ? oldItem.url : fresh.url;

    const changed = (
      betterAuthor !== oldItem.authorName
      || betterText !== oldItem.text
      || betterTs !== oldItem.ts
      || betterThumb !== oldItem.thumb
      || betterMedia !== oldItem.mediaType
      || betterImages.length !== (oldItem.images ? oldItem.images.length : 0)
      || betterVideos.length !== (oldItem.videos || []).length
      || betterLinks.length !== (oldItem.links ? oldItem.links.length : 0)
      || Math.max(oldItem.likes || 0, fresh.likes || 0) !== (oldItem.likes || 0)
    );
    if (!changed) return null;

    return {
      ...oldItem,
      url: betterUrl,
      handle: betterHandle,
      authorName: betterAuthor,
      text: betterText,
      truncated: Boolean(fresh.truncated && betterText === fresh.text),
      ts: betterTs,
      likes: Math.max(oldItem.likes || 0, fresh.likes || 0),
      reposts: Math.max(oldItem.reposts || 0, fresh.reposts || 0),
      replies: Math.max(oldItem.replies || 0, fresh.replies || 0),
      views: Math.max(oldItem.views || 0, fresh.views || 0),
      mediaType: betterMedia,
      thumb: betterThumb,
      images: betterImages,
      videos: betterVideos,
      links: betterLinks,
      searchText: normalizeSearch(`${betterText} ${betterAuthor} ${betterHandle} ${betterLinks.join(' ')}`),
    };
  }

  // Should this post enter the current list? Saved items: always. A person: only what they wrote,
  // plus their reposts when asked. Ads and other people's posts in a conversation stay out.
  function belongsHere(post) {
    if (!source || source.type !== 'profile') return true;
    if (post.handleRaw.toLowerCase() === source.handle) return true;
    if (!post.hasTime) return false;
    const repostsTab = /\/reposts\/?$/.test(location.pathname);
    post.repost = post.hasContext || repostsTab;
    return post.repost && (includeReposts || repostsTab);
  }

  // `seen` (optional) collects every id met during a run, in order, even the ones we already had.
  function parseVisibleTweetsFromDom(existingMap, nextOrderRef, maxCount = Infinity, seen = null) {
    const candidates = Array.from(document.querySelectorAll(
      'article, [data-testid="tweet"], div[role="article"]'
    ));
    // Fallback: if X renders timeline cells without <article> / [role="article"], include cells with status links.
    const candidateCells = Array.from(document.querySelectorAll('[data-testid="cellInnerDiv"]'));
    for (const cell of candidateCells) {
      if (!cell.querySelector('article, [role="article"], [data-testid="tweet"]') && cell.querySelector('a[href*="/status/"]')) {
        candidates.push(cell);
      }
    }

    document.dispatchEvent(new CustomEvent('saudalabs-find-videos')); // page-video.js answers right away
    const seenEls = new Set();
    let added = 0;

    for (const art of candidates) {
      if (seenEls.has(art)) continue;
      seenEls.add(art);
      // Skip nested quoted tweets so we only count each top-level bookmark card once.
      if (art.parentElement && art.parentElement.closest('article, [data-testid="tweet"]')) {
        continue;
      }
      // The new X wraps each <article> in a <div role="article">. Read the inner one, or its own text looks like a quote.
      if (art.tagName !== 'ARTICLE' && art.querySelector('article')) continue;

      let extracted = extractTweetFromScope(art, art);
      // If an article/role="article" sub-card lacked core metadata, widen to its cellInnerDiv if safe.
      if (extracted && !extracted.hasCoreMeta) {
        const cell = art.closest('[data-testid="cellInnerDiv"], [role="listitem"]');
        if (cell) {
          const siblingArticles = Array.from(cell.querySelectorAll('article[data-testid="tweet"], [data-testid="tweet"], article[role="article"]'))
            .filter((el) => el !== art && !art.contains(el));
          if (siblingArticles.length === 0) {
            const wider = extractTweetFromScope(cell, art);
            if (wider && wider.id === extracted.id) extracted = wider;
          }
        }
      }
      if (!extracted || extracted.isAd || !belongsHere(extracted)) continue;

      const { id, handleRaw, hasCoreMeta, hasTime, hasContext, isAd, ...fields } = extracted;
      if (seen && !seen.has(id)) seen.set(id, seen.size);
      if (existingMap.has(id)) {
        const upgraded = mergeExtractedIntoItem(existingMap.get(id), extracted);
        if (upgraded) {
          existingMap.set(id, upgraded);
          added++;
        }
        continue;
      }
      if (existingMap.size >= maxCount) break;

      const item = {
        id,
        order: nextOrderRef.value++,
        ...fields,
        searchText: normalizeSearch(`${fields.text} ${fields.authorName} ${fields.handle} ${fields.links.join(' ')}`),
      };
      existingMap.set(id, item);
      added++;
    }

    return added;
  }

  // ---------- Exporters (CSV / JSON / Markdown) ----------
  // The BOM at the front makes Excel read the file as UTF-8 instead of turning accents into confetti.
  // Excel splits columns on ";" wherever the decimal mark is a comma (Brazil, most of Europe).
  function buildCsv(items) {
    const SEP = (1.5).toLocaleString(navigator.language).includes(',') ? ';' : ',';
    const header = ['Order', 'Date', 'Author', 'Handle', 'Media', 'Likes', 'Reposts', 'Replies', 'Views', 'Text', 'Links', 'Images', 'Videos', 'Type', 'URL'];
    const rows = [header.join(SEP)];
    for (const b of items) {
      const cols = [
        b.order + 1,
        formatIsoDate(b.ts),
        csvText(b.authorName),
        (b.handle || '').replace(/^@/, ''), // a leading @ would count as a formula
        b.mediaType,
        b.likes,
        b.reposts,
        b.replies,
        b.views,
        csvText(b.text),
        (b.links || []).join(' | '),
        (b.images || []).join(' | '),
        b.videos.join(' | '),
        b.repost ? 'Repost' : 'Post',
        b.url,
      ];
      rows.push(cols.map(csvCell).join(SEP));
    }
    return '\uFEFF' + rows.join('\r\n') + '\r\n';
  }

  // Every field except the search helper, plus a readable date.
  function buildJson(items) {
    const clean = items.map(({ searchText, ...rest }) => ({ ...rest, date: formatIsoDate(rest.ts) }));
    return JSON.stringify(clean, null, 2);
  }

  // Notes-friendly export. The headings stay in English on purpose so files look the same for everyone.
  function buildMarkdown(items) {
    const lines = [
      source && source.type === 'profile' ? `# Posts by @${source.handle} on X (Twitter)` : '# X (Twitter) Bookmarks Export',
      '',
      `- **Exported:** ${new Date().toISOString().slice(0, 10)}`,
      `- **Total posts:** ${items.length}`,
      '',
      '---',
      '',
    ];
    for (const b of items) {
      const dateStr = formatIsoDate(b.ts) || 'Unknown date';
      lines.push(`## ${b.authorName} (${b.handle}) · ${dateStr}`);
      lines.push('');
      if (b.text) lines.push(b.text);
      if (b.images.length) {
        if (b.text) lines.push('');
        b.images.forEach((imgUrl, idx) => {
          lines.push(b.images.length > 1 ? `![Image ${idx + 1}](${imgUrl})` : `![Image](${imgUrl})`);
        });
      }
      b.videos.forEach((v) => lines.push('', `[Video (MP4)](${v})`));
      lines.push('');
      lines.push(`- **Type:** ${b.mediaType} · **Likes:** ${formatNumber(b.likes)} · **Reposts:** ${formatNumber(b.reposts)} · **Views:** ${formatNumber(b.views)}`);
      if (b.repost) lines.push(`- **Reposted by:** @${source && source.handle}`);
      lines.push(`- **Post:** ${b.url}`);
      if (b.truncated) lines.push('- **Note:** long post, X showed only the beginning. Open the link to read it all.');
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
      gap: 8px 14px;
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
    .x-bm-limit-input {
      width: 72px;
      border: 1px solid #d5dae4;
      border-radius: 8px;
      padding: 6px;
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
    .x-bm-speed-select {
      padding: 5px 8px;
      border: 1px solid #cfd6e1;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 600;
      background: #ffffff;
      color: #0f1419;
      font-family: inherit;
      cursor: pointer;
    }
    .x-bm-check-wrap {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      font-weight: 600;
      color: #334155;
      background: #ffffff;
      border: 1px solid #cfd6e1;
      border-radius: 8px;
      padding: 5px 9px;
      cursor: pointer;
      user-select: none;
    }
    .x-bm-check-wrap input {
      margin: 0;
      accent-color: #1d9bf0;
      cursor: pointer;
    }
    .x-bm-thumb-wrap {
      position: relative;
      flex-shrink: 0;
      width: 68px;
      height: 68px;
    }
    .x-bm-thumb-count {
      position: absolute;
      right: 4px;
      bottom: 4px;
      background: rgba(15, 20, 25, 0.82);
      color: #ffffff;
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 999px;
      line-height: 1.3;
    }

    .x-bm-exportbar { background: #ffffff; border-bottom: 1px solid #e6e8ee; padding: 9px 18px; }
    .x-bm-export-label { font-size: 12.5px; margin-right: 4px; }
    .x-bm-note { font-size: 12px; color: #536471; margin-top: 6px; }
    .x-bm-sep { width: 1px; height: 20px; background: #cfd6e1; margin: 0 4px; }
    .x-bm-more { position: relative; }
    .x-bm-more summary { list-style: none; }
    .x-bm-more summary::-webkit-details-marker { display: none; }
    .x-bm-more-menu {
      position: absolute; z-index: 5; top: calc(100% + 6px); left: 0; min-width: 220px;
      display: flex; flex-direction: column; align-items: stretch; gap: 8px; padding: 10px;
      background: #ffffff; border: 1px solid #cfd6e1; border-radius: 10px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
    }
    .x-bm-footer-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #536471; cursor: pointer; margin-top: 8px; }
    .x-bm-footer-mini .x-bm-footer-toggle { margin-top: 0; }
    .x-bm-footer-toggle input { margin: 0; accent-color: #1d9bf0; }

    .x-bm-body {
      flex: 1;
      overflow-y: auto;
      padding: 12px 18px;
      min-height: 90px;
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
      flex-shrink: 0;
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
      background: #0b6f99;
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
    .x-bm-kit-note { display: block; font-size: 12px; margin-bottom: 6px; color: inherit; opacity: 0.8; }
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
    #x-bm-backdrop [hidden] { display: none !important; }
    #x-bm-backdrop :focus-visible, #x-bm-launcher :focus-visible { outline: 2px solid #1d9bf0; outline-offset: 2px; }

    /* Dark, for X's Dim and Lights out themes */
    #x-bm-backdrop.x-bm-dark { color-scheme: dark; }
    .x-bm-dark #x-bm-modal { background: #10161d; color: #e7e9ea; border-color: #2f3a45; }
    .x-bm-dark .x-bm-header, .x-bm-dark .x-bm-controls, .x-bm-dark .x-bm-footer { background: #161e27; border-color: #2a3541; }
    .x-bm-dark .x-bm-exportbar, .x-bm-dark .x-bm-more-menu { background: #161e27; border-color: #2a3541; }
    .x-bm-dark .x-bm-sep { background: #37444f; }
    .x-bm-dark .x-bm-note, .x-bm-dark .x-bm-footer-toggle { color: #a0abb6; }
    .x-bm-dark .x-bm-syncbar { background: #131a22; border-color: #2a3541; color: #a9b4bf; }
    .x-bm-dark .x-bm-card { background: #161e27; border-color: #2a3541; }
    .x-bm-dark .x-bm-card:hover { border-color: #43525f; }
    .x-bm-dark .x-bm-title, .x-bm-dark .x-bm-author, .x-bm-dark .x-bm-text, .x-bm-dark .x-bm-kofi-title { color: #e7e9ea; }
    .x-bm-dark .x-bm-subtitle, .x-bm-dark .x-bm-handle, .x-bm-dark .x-bm-card-foot, .x-bm-dark .x-bm-empty, .x-bm-dark .x-bm-status-text, .x-bm-dark .x-bm-kofi-text, .x-bm-dark .x-bm-footer-mini { color: #a0abb6; }
    .x-bm-dark .x-bm-btn:not(.x-bm-btn-primary), .x-bm-dark .x-bm-close, .x-bm-dark .x-bm-search, .x-bm-dark .x-bm-select, .x-bm-dark .x-bm-filter-btn, .x-bm-dark .x-bm-limit-input, .x-bm-dark .x-bm-speed-select, .x-bm-dark .x-bm-check-wrap, .x-bm-dark .x-bm-mini-btn { background: #1d2731; border-color: #37444f; color: #dfe3e6; }
    .x-bm-dark .x-bm-btn:not(.x-bm-btn-primary):hover:not(:disabled), .x-bm-dark .x-bm-close:hover, .x-bm-dark .x-bm-mini-btn:hover { background: #2a3744; color: #ffffff; }
    .x-bm-dark .x-bm-filter-btn.active { background: #1d9bf0; border-color: #1d9bf0; color: #ffffff; }
    .x-bm-dark .x-bm-badge { background: #12324a; color: #8ecbf8; }
    .x-bm-dark .x-bm-kofi-card { background: #13222e; border-color: #234257; }
    .x-bm-dark .x-bm-thumb { background: #1d2731; border-color: #37444f; }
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
  let source = null; // see routeSource()
  let searchQuery = '';
  let mediaFilter = 'All';
  let sortBy = 'order';
  // True while auto-scroll is running; several buttons politely step aside.
  let isSyncing = false;
  let stopRequested = false;
  let isDownloadingImages = false;
  let zipCancelRequested = false;
  let statusMessage = t('x_statusHint');
  let btnHidden = readPref(STORAGE_KEYS.btnHidden);
  let kofiDismissed = readPref(STORAGE_KEYS.kofiDismissed);
  let includeReposts = readPref(STORAGE_KEYS.includeReposts);
  let btnOff = readPref(STORAGE_KEYS.btnOff); // no button on the page at all; the toolbar icon still works
  let quantity = null; // what the person picked in "How many"; null = our suggestion for this list
  let ranBefore = false; // was this list collected at least once?
  let watching = null; // the profile whose posts we keep reading while you scroll by hand
  let scrollSpeed = (() => {
    try {
      const s = localStorage.getItem(STORAGE_KEYS.scrollSpeed);
      return SCROLL_SPEEDS[s] ? s : 'fast';
    } catch (_) { return 'fast'; }
  })();
  let renderLimit = 100;
  let searchTimer = null;

  // DOM refs
  let launcher = null;
  let liveBar = null;
  let liveBarText = null;
  let backdrop = null;
  let searchInput = null;
  let sortSelect = null;
  let filterButtons = {};
  let statusEl = null;
  let quantitySelect = null;
  let limitInput = null;
  let findBar = null;
  let exportBar = null;
  let exportLabel = null;
  let speedSelect = null;
  let collectBtn = null;
  let clearBtn = null;
  let olderBtn = null;
  let titleEl = null;
  let repostsWrap = null;
  let clearArmed = 0;
  let lastFocus = null;
  let csvBtn = null;
  let jsonBtn = null;
  let mdBtn = null;
  let imagesZipBtn = null;
  let bodyArea = null;
  let footerArea = null;

  const isProfile = () => Boolean(source && source.type === 'profile');
  const noun = (n) => t(isProfile() ? (n === 1 ? 'x_postOne' : 'x_postMany') : (n === 1 ? 'x_bookmarkOne' : 'x_bookmarkMany'));
  const filePrefix = () => (isProfile() ? `x-${source.handle}-posts` : 'x-bookmarks');
  const canCollect = () => { const r = routeSource(); return Boolean(r && source && r.type === source.type && (r.type === 'bookmarks' || r.handle === source.handle)); };
  // How many posts the next run should bring: 'new', 'all' or a number.
  const howMany = () => {
    if (quantity === 'custom') return Math.max(0, parseInt(limitInput && limitInput.value, 10) || 0) || 'all';
    if (quantity && (quantity !== 'new' || ranBefore)) return /^\d+$/.test(quantity) ? Number(quantity) : quantity;
    return ranBefore ? 'new' : (isProfile() ? 100 : 'all');
  };
  const inOrder = (list) => list.map((b, i) => ({ ...b, order: i }));

  // Follows the page: loads the list that belongs to it. Away from any list, the last one stays available.
  // Anything harvested before we knew the account is kept and merged in.
  let switching = null;
  function followRoute() {
    if (switching) return switching;
    const next = routeSource();
    if (isSyncing || isDownloadingImages || !next) return Promise.resolve();
    if (source && source.type === next.type && source.key === next.key) return Promise.resolve();
    switching = (async () => {
      await saveNow();
      const stored = await loadList(next);
      const memory = source && next.type === 'bookmarks' && source.type === 'bookmarks' && !source.key ? bookmarks : [];
      const ids = new Set(stored.map((b) => b.id));
      source = next;
      quantity = null;
      ranBefore = stored.length > 0 && await wasCollected(next);
      bookmarks = inOrder(stored.concat(memory.filter((b) => !ids.has(b.id))));
      if (memory.length) saveSoon();
      statusMessage = bookmarks.length ? t('x_statusLoaded', bookmarks.length) : t(isProfile() ? 'x_statusHintProfile' : 'x_statusHint');
      renderLauncher();
      if (backdrop) { paintSource(); renderList(); }
    })().finally(() => { switching = null; });
    return switching;
  }

  // Grabs what is on screen right now. Only on a page whose list is the one loaded.
  let known = new Map(); // id -> post; rebuilt only when the list itself was replaced
  let knownFor = null;

  function harvestVisibleNow(silent = false) {
    if (!canCollect()) return 0;
    if (knownFor !== bookmarks) known = new Map(bookmarks.map((b) => [b.id, b]));
    const added = parseVisibleTweetsFromDom(known, { value: bookmarks.length });
    if (added > 0) {
      const all = Array.from(known.values());
      bookmarks = isProfile() ? inOrder(all.sort((a, b) => (b.ts || 0) - (a.ts || 0))) : all.sort((a, b) => a.order - b.order);
      known = new Map(bookmarks.map((b) => [b.id, b]));
      saveSoon();
      if (!silent) {
        statusMessage = t(added === 1 ? 'x_statusCapturedOne' : 'x_statusCapturedMany', added, bookmarks.length);
      }
    }
    knownFor = bookmarks;
    return added;
  }

  function getMediaTasks(items) {
    const tasks = [];
    const seen = new Set();
    for (const b of items) {
      const media = b.images.concat(b.videos);
      const handleClean = (b.handle || 'x').replace(/^@/, '').replace(/[^A-Za-z0-9_-]/g, '_') || 'x';
      media.forEach((rawUrl, idx) => {
        const key = imageDedupKey(rawUrl);
        if (seen.has(key)) return;
        seen.add(key);
        tasks.push({
          url: rawUrl,
          video: idx >= b.images.length,
          order: (b.order || 0) + 1,
          handle: handleClean,
          id: String(b.id || 'post').replace(/[^0-9A-Za-z_-]/g, ''),
          idx: idx + 1,
        });
      });
    }
    return tasks;
  }

  function guessImageExt(url, contentType) {
    const ct = (contentType || '').toLowerCase();
    if (ct.includes('png')) return 'png';
    if (ct.includes('webp')) return 'webp';
    if (ct.includes('gif')) return 'gif';
    if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
    try {
      const u = new URL(url);
      const fmt = (u.searchParams.get('format') || '').toLowerCase();
      if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(fmt)) return fmt === 'jpeg' ? 'jpg' : fmt;
      const m = u.pathname.match(/\.(jpe?g|png|webp|gif)$/i);
      if (m) return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    } catch (_) {}
    return 'jpg';
  }

  // In Firefox a request made by the extension is refused here, but the same request made as the page goes through.
  const pageFetch = typeof content !== 'undefined' && content && content.fetch ? (url, opts) => content.fetch(url, opts) : (url, opts) => fetch(url, opts);

  // One photo or video, with a time limit and a second chance.
  async function fetchMedia(task) {
    for (let attempt = 0; ; attempt++) {
      let timer = 0;
      const tooLong = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), task.video ? 300000 : 20000); });
      const load = async () => {
        const resp = await pageFetch(task.url, { credentials: 'omit' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        return { type: blob.type, bytes: new Uint8Array(await new Response(blob).arrayBuffer()) };
      };
      try {
        return await Promise.race([load(), tooLong]);
      } catch (err) {
        if (attempt || zipCancelRequested) throw err;
        await sleep(800);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function downloadImagesZip() {
    if (isDownloadingImages) {
      zipCancelRequested = true;
      return;
    }
    const list = getFilteredAndSorted();
    const tasks = getMediaTasks(list);
    // One big file would not fit in memory, so a long list of videos becomes several ZIPs.
    const PART_BYTES = 300 * 1024 * 1024;
    let partBytes = 0;
    let part = 0;
    let saved = 0;
    if (!tasks.length) {
      statusMessage = t('x_imagesNone');
      updateControlsState();
      return;
    }

    isDownloadingImages = true;
    zipCancelRequested = false;
    let done = 0;
    let zipEntries = [];
    const savePart = (label = '') => {
      if (!zipEntries.length) return;
      part++;
      downloadBlob(`${filePrefix()}-media-${new Date().toISOString().slice(0, 10)}${label || (part > 1 ? `-part-${part}` : '')}.zip`, buildZipBlob(zipEntries), 'application/zip');
      zipEntries = [];
      partBytes = 0;
    };
    const failedUrls = [];
    const CONCURRENCY = tasks.some((x) => x.video) ? 2 : 4;

    const refreshProgress = () => {
      const progressTxt = t('x_imagesDownloading', done, tasks.length);
      if (imagesZipBtn) imagesZipBtn.textContent = progressTxt;
      if (statusEl) statusEl.textContent = progressTxt;
    };

    updateControlsState();
    refreshProgress();

    let cursor = 0;
    const worker = async () => {
      while (!zipCancelRequested) {
        const i = cursor++;
        if (i >= tasks.length) break;
        const task = tasks[i];
        try {
          const { type, bytes } = await fetchMedia(task);
          const ext = task.video ? 'mp4' : guessImageExt(task.url, type);
          if (partBytes && partBytes + bytes.length > PART_BYTES) savePart();
          const pad = String(task.order).padStart(4, '0');
          zipEntries.push({
            name: `${pad}-${task.handle}-${task.id}-${task.idx}.${ext}`,
            bytes,
          });
          partBytes += bytes.length;
          saved++;
        } catch (_) {
          failedUrls.push(task.url);
        }
        done++;
        refreshProgress();
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, () => worker()));
      if (zipCancelRequested) {
        statusMessage = t('x_imagesCancelled', saved, tasks.length);
        savePart('-partial'); // Stopped halfway? You still get what was already downloaded.
      } else {
        if (failedUrls.length) zipEntries.push({ name: 'failed.txt', bytes: new TextEncoder().encode(failedUrls.join('\n') + '\n') });
        savePart();
        statusMessage = failedUrls.length
          ? t('x_imagesDonePartial', saved, tasks.length, failedUrls.length)
          : t('x_imagesDone', saved);
      }
    } finally {
      isDownloadingImages = false;
      zipCancelRequested = false;
      updateControlsState();
    }
  }

  // The floating button, in its normal or tucked-away form.
  function renderLauncher() {
    if (!launcher) return;
    launcher.replaceChildren();
    launcher.classList.toggle('x-bm-collapsed', btnHidden);
    if (btnOff) return;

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
    const openBtn = el('button', 'x-bm-open-btn', isProfile() ? t('x_exportProfile', source.handle) : t('x_exportBookmarks'));
    openBtn.type = 'button';
    openBtn.onclick = () => openModal();

    const hideBtn = el('button', 'x-bm-hide-btn', '›');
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
    // Inside the 5-in-1 kit this text exists; there, advertising the kit would be silly.
    if (t('kit_subtitle') === 'kit_subtitle') {
      const kit = el('a', 'x-bm-kit-note', t('x_kitNote'));
      kit.href = KOFI_URL;
      kit.target = '_blank';
      kit.rel = 'noopener noreferrer';
      footerArea.appendChild(kit);
    }

    const toggle = el('label', 'x-bm-footer-toggle');
    toggle.title = t('x_showButtonTitle');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !btnOff;
    box.onchange = () => {
      btnOff = !box.checked;
      writePref(STORAGE_KEYS.btnOff, btnOff);
      btnHidden = false;
      writePref(STORAGE_KEYS.btnHidden, false);
      renderLauncher();
      syncRoute();
    };
    toggle.append(box, el('span', '', t('x_showButton')), i18nApi.picker());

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
      footerArea.append(card, toggle);
    } else {
      const mini = el('div', 'x-bm-footer-mini');
      mini.appendChild(el('span', '', t('x_localNote')));
      const supportLink = el('a', '', t('x_kofiSupportMini'));
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.append(supportLink, toggle);
      footerArea.appendChild(mini);
    }
  }

  // Applies the media filter, the search words (all must match) and the chosen sort.
  function getFilteredAndSorted() {
    const q = normalizeSearch(searchQuery.trim());
    let list = bookmarks;
    if (mediaFilter !== 'All') {
      // A post with a photo AND a video shows up under both
      list = list.filter((b) => b.mediaType === mediaFilter || (mediaFilter === 'Photo' && b.images.length > 0));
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
    const here = canCollect();
    const busy = isSyncing || isDownloadingImages;
    collectBtn.disabled = busy || !here;
    olderBtn.hidden = !isProfile() || !bookmarks.length;
    repostsWrap.hidden = !isProfile();
    clearBtn.disabled = busy || !bookmarks.length;
    findBar.hidden = !bookmarks.length;
    exportBar.hidden = !bookmarks.length;

    const many = howMany();
    for (const opt of quantitySelect.options) if (opt.value === 'new') opt.hidden = opt.disabled = !ranBefore;
    quantitySelect.value = quantity === 'custom' ? 'custom' : String(many);
    limitInput.hidden = quantity !== 'custom';
    collectBtn.textContent = many === 'new' ? t('x_collectNew') : (many === 'all' ? t('x_collectAll') : t('x_collectLatest', many));

    exportLabel.textContent = t('x_exportLabel', filtered.length, noun(filtered.length));
    for (const b of [csvBtn, jsonBtn, mdBtn]) b.disabled = !filtered.length;
    if (!isDownloadingImages) {
      const tasks = getMediaTasks(filtered);
      const nVideos = tasks.filter((x) => x.video).length;
      imagesZipBtn.disabled = !tasks.length;
      imagesZipBtn.textContent = nVideos ? t('x_mediaZip', tasks.length - nVideos, nVideos) : t('x_imagesZip', tasks.length);
      statusEl.textContent = statusMessage + (filtered.length < bookmarks.length ? t('x_showing', filtered.length, bookmarks.length) : '');
    }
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
        el('div', 'x-bm-empty', isProfile() ? t('x_emptyProfile', source.handle) : t('x_emptyNone'))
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
        const thumbWrap = el('div', 'x-bm-thumb-wrap');
        const img = document.createElement('img');
        img.className = 'x-bm-thumb';
        img.src = b.thumb;
        img.alt = '';
        img.loading = 'lazy';
        thumbWrap.appendChild(img);
        if (b.images && b.images.length > 1) {
          thumbWrap.appendChild(el('span', 'x-bm-thumb-count', `+${b.images.length - 1}`));
        }
        card.appendChild(thumbWrap);
      }

      const main = el('div', 'x-bm-card-main');
      const head = el('div', 'x-bm-card-head');
      const who = el('div');
      who.appendChild(el('span', 'x-bm-author', b.authorName));
      who.appendChild(el('span', 'x-bm-handle', `${b.handle}${b.ts ? ' · ' + formatDate(b.ts) : ''}`));
      head.append(who, el('span', 'x-bm-badge', (b.repost ? 'Repost · ' : '') + mediaLabel(b.mediaType)));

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

  // Waits until X renders new nodes/height after a scroll jump, or until timeoutMs elapses.
  function waitForDomChange(timeoutMs) {
    return new Promise((resolve) => {
      const target = document.querySelector('[data-testid="primaryColumn"], main') || document.body;
      let settled = false;
      let obs = null;
      const done = (changed) => {
        if (settled) return;
        settled = true;
        if (obs) obs.disconnect();
        clearTimeout(timer);
        resolve(changed);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.addedNodes && m.addedNodes.length > 0) {
            done(true);
            return;
          }
        }
      });
      obs.observe(target, { childList: true, subtree: true });
    });
  }

  // X's own "Something went wrong. Try again" button, in the languages we meet most.
  function findRetryButton() {
    return Array.from(document.querySelectorAll('[data-testid="primaryColumn"] button, main button'))
      .find((b) => /^(retry|try again|tentar novamente|tente novamente|reintentar|intentar de nuevo|réessayer|erneut versuchen)$/i.test((b.textContent || '').trim())) || null;
  }

  // The main trick: scroll X by itself and collect posts as they appear.
  // It starts at the top, adapts to X's render speed via MutationObserver, and stops safely
  // after several idle rounds, on target count, on Stop, or when leaving the page.
  async function runAutoScrollCollect() {
    if (isSyncing) return;
    await followRoute();
    if (isSyncing || !canCollect()) return;
    isSyncing = true;
    stopRequested = false;

    // Collapse modal into slim bottom progress bar so X scrolls & loads natively at full speed
    closeModal();
    ensureLiveBar();
    stayOnPage();
    liveBar.classList.add('x-bm-active');

    const preset = SCROLL_SPEEDS[scrollSpeed] || SCROLL_SPEEDS.fast;
    // "Latest N" starts from the top and counts only this run; "All" keeps adding to the saved list
    const many = howMany();
    const goal = typeof many === 'number' ? many : 0;
    const cached = bookmarks.slice();
    const cachedIds = new Set(cached.map((b) => b.id));
    const stopAtKnown = many === 'new' && cached.length > 0;
    const map = goal > 0 ? new Map() : new Map(cached.map((b) => [b.id, b]));
    const nextOrderRef = { value: goal > 0 ? 0 : cached.length };
    const max = goal > 0 ? goal : Infinity;
    const seen = new Map(); // id -> position in this run
    let idleRounds = 0;
    let quietRounds = 0; // rounds in which not a single new post showed up, known or not
    let retries = 0;
    let rounds = 0;
    let leftPage = false;
    let xFailed = false;
    let caughtUp = false;
    let cacheOk = true;

    const updateLiveBar = () => {
      liveBarText.textContent = goal > 0
        ? t('x_liveLatest', goal, Math.min(map.size, goal))
        : t('x_liveAll', bookmarks.length);
    };

    // A person's posts go by date. Saved items follow the order X shows them, so new ones land on top.
    const mergeRun = () => {
      const place = (b) => (seen.has(b.id) ? seen.get(b.id) : 1e9 + b.order);
      const all = goal > 0
        ? Array.from(map.values()).concat(cached.filter((b) => !map.has(b.id)))
        : Array.from(map.values());
      all.sort(isProfile() ? (a, b) => (b.ts || 0) - (a.ts || 0) : (a, b) => place(a) - place(b));
      bookmarks = inOrder(all);
      saveSoon();
    };

    // Reads the screen once. True when something new appeared, even if it was already in the saved list.
    const readScreen = () => {
      const before = seen.size;
      const added = parseVisibleTweetsFromDom(map, nextOrderRef, max, seen);
      if (added > 0) mergeRun();
      return added > 0 || seen.size > before;
    };

    // "Only new": enough known posts in a row means we met the part collected last time.
    const metOldPosts = () => {
      if (!stopAtKnown || seen.size < 20) return false;
      return Array.from(seen.keys()).slice(-20).every((id) => cachedIds.has(id));
    };

    try {
      updateLiveBar();
      window.scrollTo(0, 0);
      await sleep(preset.initWait);
      while (!stopRequested && idleRounds < 8 && quietRounds < 12) {
        if (!canCollect()) { leftPage = true; break; }
        let progress = readScreen();
        rounds++;
        if (rounds % 15 === 0) cacheOk = (await saveNow()) && cacheOk;
        updateLiveBar();
        if (goal > 0 && map.size >= goal) break;
        if (metOldPosts()) { caughtUp = true; break; }

        const retryBtn = findRetryButton();
        if (retryBtn) {
          if (retries >= 5) { xFailed = true; break; }
          retries++;
          liveBarText.textContent = t('x_liveRetry', retries);
          await sleep(2000 * retries);
          if (stopRequested) break;
          if (retryBtn.isConnected) retryBtn.click();
          await waitForDomChange(4000);
          continue;
        }

        const beforeY = window.scrollY;
        const stepPx = Math.max(700, Math.round(window.innerHeight * preset.stepFactor));
        // One jump, not a glide: a smooth scroll makes X repaint its whole timeline dozens of times per step.
        window.scrollBy({ top: stepPx, behavior: 'instant' });
        await sleep(preset.minWait);
        if (!canCollect()) { leftPage = true; break; }

        // Quick check right after minWait: if new posts are already mounted, keep scrolling fast!
        progress = readScreen() || progress;
        if (progress) {
          quietRounds = 0;
          idleRounds = 0;
          retries = 0;
          updateLiveBar();
          await sleep(preset.settleWait);
          continue;
        }

        // Otherwise wait adaptively via MutationObserver for X's next batch to render.
        quietRounds++;
        const hasSpinner = Boolean(document.querySelector('[data-testid="primaryColumn"] [role="progressbar"], main [role="progressbar"], main [role="status"]'));
        const domChanged = await waitForDomChange(hasSpinner ? Math.max(preset.maxWait, 1800) : preset.maxWait);
        if (domChanged) await sleep(preset.settleWait);
        else if (quietRounds >= 3) await sleep(500); // gentle backoff when X is slow

        if (!domChanged && window.scrollY === beforeY) idleRounds++;
        else idleRounds = 0;
      }
      dirty = true;
      cacheOk = (await saveNow()) && cacheOk;
      if (seen.size) {
        ranBefore = true;
        quantity = null;
        try { if (source.key) await extApi.storage.local.set({ [`${source.key}:ran`]: true }); } catch (_) {}
      }
      const total = bookmarks.length;
      if (leftPage) statusMessage = t('x_statusLeftPage', total);
      else if (stopRequested) statusMessage = t('x_statusStopped', total);
      else if (xFailed) statusMessage = t('x_statusXFailed', total);
      else if (seen.size === 0) statusMessage = t('x_statusNoneFound');
      else if (caughtUp) statusMessage = t('x_statusCaughtUp', total - cached.length, total);
      else if (goal > 0) statusMessage = t('x_statusDone', Math.min(goal, map.size), total);
      else statusMessage = t('x_statusFinished', total);
      if (!cacheOk) statusMessage += ' ' + t('x_cacheFull');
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
    titleEl = el('h2', 'x-bm-title', t('x_name'));
    titleBox.appendChild(titleEl);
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
    searchInput.setAttribute('aria-label', t('x_searchPlaceholder'));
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
      btn.setAttribute('aria-pressed', String(kind === mediaFilter));
      btn.onclick = () => {
        mediaFilter = kind;
        renderLimit = 100;
        Object.entries(filterButtons).forEach(([k, b]) => {
          b.classList.toggle('active', k === mediaFilter);
          b.setAttribute('aria-pressed', String(k === mediaFilter));
        });
        renderList();
      };
      filterButtons[kind] = btn;
      pills.appendChild(btn);
    });

    sortSelect = el('select', 'x-bm-select');
    sortSelect.setAttribute('aria-label', t('x_sortLabel'));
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

    findBar = controls;
    controls.append(searchInput, pills, sortSelect);

    const collectBar = el('div', 'x-bm-syncbar');
    statusEl = el('div', 'x-bm-status-text', statusMessage);
    statusEl.setAttribute('role', 'status');

    quantitySelect = el('select', 'x-bm-select');
    quantitySelect.setAttribute('aria-label', t('x_quantity'));
    [['new', t('x_qNew')], ...[20, 50, 100, 200, 500].map((n) => [String(n), t('x_qLatest', n)]), ['all', t('x_qAll')], ['custom', t('x_qCustom')]].forEach(([val, label]) => {
      const opt = el('option', '', label);
      opt.value = val;
      quantitySelect.appendChild(opt);
    });
    quantitySelect.onchange = () => {
      quantity = quantitySelect.value;
      updateControlsState();
      if (quantity === 'custom') limitInput.focus();
    };
    limitInput = el('input', 'x-bm-limit-input');
    limitInput.type = 'number';
    limitInput.min = '1';
    limitInput.value = '40';
    limitInput.setAttribute('aria-label', t('x_quantity'));
    limitInput.oninput = () => updateControlsState();

    speedSelect = el('select', 'x-bm-speed-select');
    speedSelect.title = t('x_speedTitle');
    speedSelect.setAttribute('aria-label', t('x_speedTitle'));
    [
      ['normal', t('x_speedNormal')],
      ['fast', t('x_speedFast')],
      ['turbo', t('x_speedTurbo')],
    ].forEach(([val, label]) => {
      const opt = el('option', '', label);
      opt.value = val;
      if (val === scrollSpeed) opt.selected = true;
      speedSelect.appendChild(opt);
    });
    speedSelect.onchange = () => {
      scrollSpeed = SCROLL_SPEEDS[speedSelect.value] ? speedSelect.value : 'fast';
      try { localStorage.setItem(STORAGE_KEYS.scrollSpeed, scrollSpeed); } catch (_) {}
    };

    collectBtn = el('button', 'x-bm-btn x-bm-btn-primary', t('x_collectAll'));
    collectBtn.type = 'button';
    collectBtn.onclick = () => runAutoScrollCollect();

    const makeCheck = (label, title, checked, onChange) => {
      const wrap = el('label', 'x-bm-check-wrap');
      wrap.title = t(title);
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = checked;
      box.onchange = () => onChange(box.checked);
      wrap.append(box, el('span', '', t(label)));
      return wrap;
    };
    repostsWrap = makeCheck('x_reposts', 'x_repostsTitle', includeReposts, (on) => {
      includeReposts = on;
      writePref(STORAGE_KEYS.includeReposts, on);
      renderList();
    });

    // X stops a profile after a few thousand posts. Its search still finds the older ones, so we continue there.
    olderBtn = el('button', 'x-bm-btn', t('x_older'));
    olderBtn.type = 'button';
    olderBtn.onclick = () => {
      const oldest = bookmarks.reduce((min, b) => (!b.repost && b.ts && b.ts < min ? b.ts : min), Date.now());
      const until = new Date(oldest + 86400000).toISOString().slice(0, 10); // the search leaves the "until" day out
      location.assign(`https://x.com/search?q=${encodeURIComponent(`from:${source.handle} until:${until}`)}&f=live#${OPEN_FLAG}`);
    };

    csvBtn = el('button', 'x-bm-btn', 'Excel (CSV)');
    csvBtn.type = 'button';
    csvBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`${filePrefix()}-${new Date().toISOString().slice(0, 10)}.csv`, buildCsv(list), 'text/csv;charset=utf-8');
      flashButton(csvBtn, t('x_saved'));
    };

    jsonBtn = el('button', 'x-bm-btn', 'JSON');
    jsonBtn.type = 'button';
    jsonBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`${filePrefix()}-${new Date().toISOString().slice(0, 10)}.json`, buildJson(list), 'application/json;charset=utf-8');
      flashButton(jsonBtn, t('x_saved'));
    };

    mdBtn = el('button', 'x-bm-btn', 'Markdown');
    mdBtn.type = 'button';
    mdBtn.onclick = () => {
      const list = getFilteredAndSorted();
      if (!list.length) return;
      downloadBlob(`${filePrefix()}-${new Date().toISOString().slice(0, 10)}.md`, buildMarkdown(list), 'text/markdown;charset=utf-8');
      flashButton(mdBtn, t('x_saved'));
    };

    imagesZipBtn = el('button', 'x-bm-btn', '');
    imagesZipBtn.type = 'button';
    imagesZipBtn.onclick = () => downloadImagesZip();

    clearBtn = el('button', 'x-bm-btn', t('x_clear'));
    clearBtn.type = 'button';
    clearBtn.title = t('x_clearTitle');
    // Two clicks on purpose: a long collection should not vanish by accident.
    clearBtn.onclick = async () => {
      if (Date.now() - clearArmed > 4000) {
        clearArmed = Date.now();
        clearBtn.textContent = t('x_clearSure');
        setTimeout(() => { clearBtn.textContent = t('x_clear'); clearArmed = 0; }, 4000);
        return;
      }
      bookmarks = [];
      await forgetList(source);
      ranBefore = false;
      quantity = null;
      watching = null;
      statusMessage = t('x_statusCleared');
      renderList();
    };

    // Rarely needed, so it stays folded
    const more = el('details', 'x-bm-more');
    const menu = el('div', 'x-bm-more-menu');
    menu.append(repostsWrap, speedSelect, olderBtn, clearBtn);
    more.append(el('summary', 'x-bm-btn', t('x_options')), menu);
    modal.addEventListener('click', (e) => { if (!more.contains(e.target)) more.open = false; });
    olderBtn.title = t('x_olderTitle');

    const collectRow = el('div', 'x-bm-btn-group');
    collectRow.append(quantitySelect, limitInput, collectBtn, more);
    collectBar.append(collectRow, statusEl);

    exportBar = el('div', 'x-bm-exportbar');
    exportLabel = el('strong', 'x-bm-export-label', '');
    const exportRow = el('div', 'x-bm-btn-group');
    exportRow.append(exportLabel, csvBtn, mdBtn, jsonBtn, el('span', 'x-bm-sep'), imagesZipBtn);
    exportBar.append(exportRow, el('div', 'x-bm-note', t('x_exportNote')));

    bodyArea = el('div', 'x-bm-body');
    footerArea = el('div', 'x-bm-footer');

    modal.append(header, collectBar, findBar, exportBar, bodyArea, footerArea);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    // Keys typed in our window are ours: X has shortcuts for almost every letter.
    backdrop.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { closeModal(); return; }
      if (e.key !== 'Tab') return;
      const stops = Array.from(modal.querySelectorAll('button, input, select, a[href]')).filter((n) => !n.disabled && n.offsetParent);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });

    paintSource();
    renderFooter();
    renderList();
  }

  // Says whose list this is, in the title.
  function paintSource() {
    titleEl.textContent = isProfile() ? t('x_titleProfile', source.handle) : t('x_name');
  }

  // X has its own theme switch, so ask the page and not the system.
  function pageIsDark() {
    const rgb = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || []).map(Number);
    if (rgb.length < 3 || rgb[3] === 0) return false;
    return (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000 < 110;
  }

  // Shows the window, picking up whatever is on screen first.
  async function openModal() {
    await followRoute();
    if (isSyncing) return;
    buildModal();
    stayOnPage();
    if (source) watching = source.handle;
    harvestVisibleNow(false);
    if (!backdrop.classList.contains('x-bm-open')) lastFocus = document.activeElement;
    backdrop.classList.toggle('x-bm-dark', pageIsDark());
    backdrop.classList.add('x-bm-open');
    renderList();
    setTimeout(() => { (bookmarks.length ? searchInput : collectBtn).focus(); }, 60);
  }

  // Hides the window. Nothing is destroyed, the data stays.
  function closeModal() {
    if (!backdrop || !backdrop.classList.contains('x-bm-open')) return;
    backdrop.classList.remove('x-bm-open');
    if (lastFocus && lastFocus.isConnected) lastFocus.focus({ preventScroll: true });
  }

  // Tries to put an Export button inside X's own header. X rearranges that header now and then,
  // so if the spot cannot be found the floating button takes over.
  function mountNativeHeaderButton() {
    if (!isBookmarksRoute() || btnOff) {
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
  // Sites sometimes rebuild the whole page and sweep our pieces away with it. Put back what is missing.
  function stayOnPage() {
    injectStyles();
    for (const node of [launcher, backdrop, liveBar]) if (node && !node.isConnected) document.body.appendChild(node);
  }

  async function syncRoute() {
    if (document.hidden) return;
    stayOnPage();
    await followRoute();
    const headerMounted = mountNativeHeaderButton();
    // The floating button covers profiles, and saved items when X's header has no room for ours
    launcher.classList.toggle('x-bm-visible', Boolean(routeSource()) && !headerMounted);
    // What is on screen is always read. On a profile this starts only after you open our window there,
    // and /i/history is left alone because it mixes in likes.
    if (!isSyncing && (/^\/i\/bookmarks/i.test(location.pathname) || (isProfile() && watching === source.handle))) harvestVisibleNow(true);
  }

  // Answers the toolbar icon: open the window, or explain where to go first.
  function registerToolbarListener() {
    if (!extApi || !extApi.runtime || !extApi.runtime.onMessage) return;
    extApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SAUDALABS_XBM_OPEN') return undefined;
      if (routeSource() || bookmarks.length > 0) {
        openModal();
        sendResponse({ opened: true });
      } else {
        sendResponse({ opened: false, reason: t('x_openFirst') });
      }
      return false;
    });
  }

  // Another language was chosen: take our pieces down and build them again in it.
  function changeLanguage() {
    if (!launcher || isSyncing || isDownloadingImages) return;
    const wasOpen = backdrop && backdrop.classList.contains('x-bm-open');
    if (backdrop) backdrop.remove();
    backdrop = null;
    document.getElementById('x-bm-native-header-btn')?.remove();
    statusMessage = t('x_statusHint');
    renderLauncher();
    if (wasOpen) openModal();
  }

  // Start-up: styles, floating button, toolbar listener, then keep an eye on the route.
  function init() {
    injectStyles();
    launcher = el('div');
    launcher.id = 'x-bm-launcher';
    document.body.appendChild(launcher);
    renderLauncher();
    registerToolbarListener();
    i18nApi.onChange(changeLanguage);
    if (openOnStart) {
      history.replaceState(history.state, '', location.pathname + location.search);
      openModal();
    }

    window.addEventListener('popstate', () => setTimeout(syncRoute, 200));
    // Slow heartbeat on pages with nothing to collect
    const beat = async () => {
      try { await syncRoute(); } catch (_) {}
      setTimeout(beat, routeSource() ? 1200 : 2500);
    };
    beat();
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
