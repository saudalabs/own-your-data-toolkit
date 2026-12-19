/*
 * Top Posts for Instagram: content script.
 * Scans a profile through the same GraphQL endpoint the Instagram grid uses,
 * then lets you sort, filter, search, copy and export the results.
 * Everything runs inside your browser; nothing is sent anywhere else.
 */
(() => {
  'use strict';

  // Run once per page: a second injection would double every listener and panel.
  if (window.__IG_TOP_POSTS_LOADED__) return;
  window.__IG_TOP_POSTS_LOADED__ = true;

  const KOFI_URL = 'https://ko-fi.com/saudalabs';

  // Instagram-side identifiers. They change now and then; when they do, the scan
  // fails politely and this is the first place to look.
  const APP_ID = '936619743392459'; // Public Instagram web app ID
  const POSTS_DOC_ID = '29678261108461971'; // Same GraphQL query used by Instagram's profile grid
  const DELAY_MS = 1500; // Delay between pages to reduce rate-limit risk

  // localStorage keys for the two remembered choices (button hidden, support card dismissed).
  const STORAGE_KEYS = {
    btnHidden: 'ig_tp_btn_hidden',
    kofiDismissed: 'ig_tp_kofi_dismissed',
  };

  // Top-level Instagram routes that are NOT user profiles
  const RESERVED_ROUTES = new Set([
    'explore', 'reels', 'reel', 'direct', 'accounts', 'p', 'stories', 'tv',
    'about', 'legal', 'developer', 'developers', 'api', 'challenge', 'session',
    'emails', 'push', 'your_activity', 'settings', 'notifications', 'create',
    'nametag', 'lite', 'download', 'directory', 'web', 'graphql', 'static',
    'oauth', 'privacy', 'terms', 'press', 'jobs', 'blog', 'help', 'meta',
    'audio', 'locations', 'tags', 'hashtags', 'ar', 'fxcal', 'a', 'c', 's',
  ]);

  // Profile tabs that still count as "this is a profile page" (instagram.com/name/reels etc.).
  const PROFILE_SUBTABS = new Set(['reels', 'tagged', 'channel', 'guides', 'saved', 'reposts']);
  const USERNAME_RE = /^[a-zA-Z0-9._]{1,30}$/;

  // In Firefox content scripts, content.fetch executes with the page's origin and cookies
  const pageFetch = (typeof content !== 'undefined' && content.fetch)
    ? content.fetch.bind(content)
    : (url, opts = {}) => fetch(url, { credentials: 'include', ...opts });

  // Tiny promise-based pause, used to be gentle between pages.
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ---------- Translations ----------
  // Translations come from _locales; Firefox exposes `browser`, Chromium exposes `chrome`
  const i18nApi = (typeof browser !== 'undefined' && browser.i18n) ? browser.i18n
    : (typeof chrome !== 'undefined' && chrome.i18n) ? chrome.i18n
    : null;

  // t('key', a, b) -> translated text with $1, $2 filled in (falls back to the key itself)
  function t(key, ...values) {
    const msg = i18nApi ? i18nApi.getMessage(key, values.map(String)) : '';
    return msg || key;
  }

  // Locale used to display numbers and dates (exports keep ISO dates)
  const UI_LOCALE = (() => {
    try {
      const lang = i18nApi && i18nApi.getUILanguage();
      return lang && Intl.NumberFormat.supportedLocalesOf(lang).length ? lang : 'en-US';
    } catch (_) { return 'en-US'; }
  })();

  // localStorage can throw (private mode, blocked storage), so both helpers swallow errors and move on.
  function readPref(key) {
    try { return localStorage.getItem(key) === '1'; } catch (_) { return false; }
  }

  function writePref(key, value) {
    try {
      if (value) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch (_) {}
  }

  // Lowercase and strip accents so "cafe" finds "café" and nobody has to remember where the accents go.
  function normalizeSearch(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  // Returns the username when the current URL is a profile (or one of its tabs), otherwise null.
  function getProfileUsername() {
    const segs = location.pathname.split('/').filter(Boolean);
    if (segs.length === 0) return null;
    const first = segs[0];
    if (RESERVED_ROUTES.has(first.toLowerCase())) return null;
    if (!USERNAME_RE.test(first)) return null;
    if (segs.length === 1) return first;
    if (segs.length === 2 && PROFILE_SUBTABS.has(segs[1].toLowerCase())) return first;
    return null;
  }

  // Headers the web app itself sends; Instagram tends to ignore callers that do not look like it.
  function buildHeaders() {
    const h = {
      'x-ig-app-id': APP_ID,
      'x-requested-with': 'XMLHttpRequest',
      'x-asbd-id': '129477',
    };
    const csrf = (document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/) || [])[1];
    if (csrf) h['x-csrftoken'] = csrf;
    try {
      const claim = sessionStorage.getItem('www-claim-v2');
      if (claim) h['x-ig-www-claim'] = claim;
    } catch (_) {}
    return h;
  }

  // Digs a token out of the inline scripts of the page. Not pretty, but that is where Instagram keeps them.
  function extractPageToken(re) {
    const scripts = document.querySelectorAll('script');
    for (const s of scripts) {
      const text = s.textContent;
      if (!text) continue;
      const m = text.match(re);
      if (m) return m[1];
    }
    return null;
  }

  // Fetches one page (12 posts) of a profile. Returns { items, more, cursor }; throws readable errors.
  async function graphqlPosts(username, after) {
    // The long list of relay flags mirrors what the web app sends. Trimming it is tempting, but the server can be picky.
    const vars = {
      after: after || null,
      before: null,
      first: 12,
      last: null,
      data: {
        count: 12,
        include_reel_media_seen_timestamp: true,
        include_relationship_info: true,
        latest_besties_reel_media: true,
        latest_reel_media: true,
      },
      username,
      __relay_internal__pv__PolarisProductTagIndicatorEnabledrelayprovider: true,
      __relay_internal__pv__PolarisLinksInMediaEnabledrelayprovider: true,
      __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: true,
      __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: true,
      __relay_internal__pv__PolarisFeaturesViewCountEnabledrelayprovider: true,
      __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false,
      __relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider: false,
      __relay_internal__pv__PolarisReelsRecoDebugOverlayEnabledrelayprovider: false,
    };

    const form = new URLSearchParams({
      __a: '1',
      __comet_req: '7',
      fb_api_caller_class: 'RelayModern',
      fb_api_req_friendly_name: 'PolarisProfilePostsQuery',
      server_timestamps: 'true',
      doc_id: POSTS_DOC_ID,
      variables: JSON.stringify(vars),
    });

    const dtsg = extractPageToken(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/)
      || extractPageToken(/"dtsg":\{"token":"([^"]+)"/);
    const lsd = extractPageToken(/"LSD",\[\],\{"token":"([^"]+)"/);
    if (dtsg) form.set('fb_dtsg', dtsg);
    if (lsd) form.set('lsd', lsd);

    const h = Object.assign(buildHeaders(), {
      'content-type': 'application/x-www-form-urlencoded',
      'x-fb-friendly-name': 'PolarisProfilePostsQuery',
    });
    if (lsd) h['x-fb-lsd'] = lsd;

    const r = await pageFetch('https://www.instagram.com/api/graphql', {
      method: 'POST',
      credentials: 'include',
      headers: h,
      body: form.toString(),
    });

    if (r.status === 429) {
      throw new Error(t('ig_err_rate_limit'));
    }
    if (!r.ok) {
      throw new Error(t('ig_err_http', r.status));
    }

    const j = await r.json();
    const conn = j && j.data && j.data.xdt_api__v1__feed__user_timeline_graphql_connection;
    if (!conn) {
      const apiMsg = j && j.errors && j.errors[0] && j.errors[0].message;
      throw new Error(
        apiMsg
          ? t('ig_err_api', apiMsg)
          : t('ig_err_unexpected')
      );
    }

    const edges = Array.isArray(conn.edges) ? conn.edges : [];
    const pageInfo = conn.page_info || {};
    return {
      items: edges.map((e) => e && e.node).filter(Boolean),
      more: Boolean(pageInfo.has_next_page),
      cursor: pageInfo.end_cursor || null,
    };
  }

  // Boils a raw Instagram node down to the few fields we care about.
  // likes = -1 means "hidden by the owner"; views stay 0 for photos.
  function toPost(it) {
    const img = it.image_versions2
      || (it.carousel_media && it.carousel_media[0] && it.carousel_media[0].image_versions2);
    const candidates = img && Array.isArray(img.candidates) ? img.candidates : [];
    // With more than three sizes take the fourth (a mid-sized thumbnail); otherwise the first one.
    const thumb = candidates.length
      ? (candidates[candidates.length > 3 ? 3 : 0].url || '')
      : '';
    const caption = (it.caption && it.caption.text) || '';
    const likes = typeof it.like_count === 'number' && !it.like_and_view_counts_disabled
      ? it.like_count
      : -1;
    const comments = typeof it.comment_count === 'number' ? it.comment_count : 0;
    const views = it.play_count ?? it.ig_play_count ?? it.view_count ?? it.combined_view_count ?? 0;
    const date = new Date((it.taken_at || 0) * 1000);
    const type = it.media_type === 2 ? 'Video' : it.media_type === 8 ? 'Carousel' : 'Photo';
    const code = String(it.code || '');

    return {
      code,
      url: 'https://www.instagram.com/p/' + encodeURIComponent(code) + '/',
      likes,
      comments,
      views: typeof views === 'number' ? views : 0,
      date,
      ts: date.getTime(),
      thumb,
      caption,
      searchText: normalizeSearch(caption),
      type,
    };
  }

  // Display formatting only: numbers and dates follow the browser language, exports use ISO dates.
  function formatNumber(n) {
    return n.toLocaleString(UI_LOCALE);
  }

  function formatDate(d) {
    if (!d || Number.isNaN(d.getTime()) || d.getTime() === 0) return '';
    return d.toLocaleDateString(UI_LOCALE, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function formatIsoDate(d) {
    if (!d || Number.isNaN(d.getTime()) || d.getTime() === 0) return '';
    return d.toISOString().slice(0, 10);
  }

  // Modern clipboard API first; falls back to the old hidden-textarea trick for stricter pages.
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

  // Saves text as a file by clicking an invisible link, the web's oldest magic trick.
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

  // Quotes a CSV cell only when it needs it (comma, quote or line break).
  function csvCell(value) {
    const str = String(value ?? '');
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  // Why this exists: a caption like =HYPERLINK(...) would run as a formula the moment the CSV is opened.
  // Spreadsheets treat a leading = + - @ (or tab / CR) as a formula, so defuse it with a quote.
  function neutralizeFormula(value) {
    const str = String(value ?? '');
    return /^[=+\-@\t\r]/.test(str) ? "'" + str : str;
  }

  // Keeps usernames safe to use inside a file name.
  function safeFilenamePart(str) {
    return String(str || 'profile').replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  // Every selector is prefixed with ig-tp- so we never fight with Instagram's own CSS (we would lose).
  // ---------- Scoped Styles ----------
  const STYLES = `
    #ig-tp-launcher {
      position: fixed;
      top: 16px;
      right: 20px;
      z-index: 99990;
      display: none;
      align-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #ig-tp-launcher.ig-tp-visible {
      display: flex;
    }
    #ig-tp-launcher.ig-tp-collapsed {
      right: 0;
    }
    .ig-tp-pill {
      display: inline-flex;
      align-items: center;
      background: linear-gradient(135deg, #833ab4 0%, #e1306c 55%, #f77737 100%);
      border-radius: 999px;
      box-shadow: 0 4px 16px rgba(225, 48, 108, 0.35), 0 1px 3px rgba(0, 0, 0, 0.2);
      overflow: hidden;
      transition: transform 0.15s ease, box-shadow 0.15s ease;
    }
    .ig-tp-pill:hover {
      transform: translateY(-1px);
      box-shadow: 0 6px 20px rgba(225, 48, 108, 0.45), 0 2px 5px rgba(0, 0, 0, 0.22);
    }
    .ig-tp-open-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: #fff;
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 10px 12px 10px 15px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
    }
    .ig-tp-hide-btn {
      appearance: none;
      border: none;
      border-left: 1px solid rgba(255, 255, 255, 0.28);
      background: rgba(0, 0, 0, 0.08);
      color: rgba(255, 255, 255, 0.92);
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 10px 10px;
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .ig-tp-hide-btn:hover {
      background: rgba(0, 0, 0, 0.22);
      color: #fff;
    }
    .ig-tp-edge-tab {
      appearance: none;
      border: none;
      background: linear-gradient(135deg, #833ab4 0%, #e1306c 60%, #f77737 100%);
      color: #fff;
      padding: 8px 6px 8px 9px;
      border-radius: 10px 0 0 10px;
      cursor: pointer;
      font: 600 13px/1 sans-serif;
      opacity: 0.48;
      box-shadow: -2px 2px 10px rgba(0, 0, 0, 0.2);
      transition: opacity 0.15s ease, padding-right 0.15s ease;
    }
    .ig-tp-edge-tab:hover {
      opacity: 1;
      padding-right: 11px;
    }

    #ig-tp-backdrop {
      position: fixed;
      inset: 0;
      z-index: 100000;
      background: rgba(15, 18, 26, 0.72);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #ig-tp-panel {
      width: min(1160px, 100%);
      height: min(88vh, 860px);
      background: #ffffff;
      color: #16181d;
      border-radius: 14px;
      box-shadow: 0 18px 60px rgba(0, 0, 0, 0.42);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      font-size: 14px;
      line-height: 1.4;
      box-sizing: border-box;
    }
    #ig-tp-panel *, #ig-tp-panel *::before, #ig-tp-panel *::after {
      box-sizing: border-box;
    }

    .ig-tp-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 13px 18px;
      border-bottom: 1px solid #e6e8ee;
      background: #fafbfc;
      flex-wrap: wrap;
    }
    .ig-tp-title-group {
      display: flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
    }
    .ig-tp-brand {
      font-weight: 700;
      font-size: 15px;
      color: #16181d;
      white-space: nowrap;
    }
    .ig-tp-user-badge {
      background: #f1f3f7;
      color: #363b47;
      border: 1px solid #dfe3ec;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ig-tp-scan-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .ig-tp-btn {
      appearance: none;
      border: 1px solid #d5d9e2;
      background: #ffffff;
      color: #1f2430;
      border-radius: 8px;
      padding: 7px 12px;
      font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: background 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
      white-space: nowrap;
    }
    .ig-tp-btn:hover:not(:disabled) {
      background: #f3f5f8;
      border-color: #bfc5d2;
    }
    .ig-tp-btn:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    .ig-tp-btn-primary {
      border: none;
      background: linear-gradient(135deg, #833ab4 0%, #e1306c 60%, #f77737 100%);
      color: #ffffff;
    }
    .ig-tp-btn-primary:hover:not(:disabled) {
      filter: brightness(1.06);
      background: linear-gradient(135deg, #833ab4 0%, #e1306c 60%, #f77737 100%);
    }
    .ig-tp-btn-danger {
      border-color: #f1c0c9;
      background: #fff4f6;
      color: #b4233d;
    }
    .ig-tp-btn-danger:hover:not(:disabled) {
      background: #ffe6eb;
      border-color: #e49aa8;
    }
    .ig-tp-btn-icon {
      padding: 7px 10px;
    }

    .ig-tp-select, .ig-tp-input {
      border: 1px solid #d5d9e2;
      background: #ffffff;
      color: #16181d;
      border-radius: 8px;
      padding: 7px 10px;
      font: 500 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      outline: none;
    }
    .ig-tp-select:focus, .ig-tp-input:focus {
      border-color: #e1306c;
      box-shadow: 0 0 0 2px rgba(225, 48, 108, 0.16);
    }

    .ig-tp-toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 18px;
      border-bottom: 1px solid #eceef3;
      background: #ffffff;
      flex-wrap: wrap;
    }
    .ig-tp-custom-limit {
      width: 82px;
      display: none;
    }
    .ig-tp-custom-limit.ig-tp-show {
      display: inline-block;
    }
    .ig-tp-type-group {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: #f5f6f9;
      border: 1px solid #dfe3ec;
      border-radius: 8px;
      padding: 3px;
    }
    .ig-tp-type-pill {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: #464d5c;
      border-radius: 6px;
      padding: 4px 8px;
      font: 600 12px/1.15 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
    }
    .ig-tp-type-pill:hover {
      background: #e9ecf2;
      color: #16181d;
    }
    .ig-tp-type-pill.ig-tp-active {
      background: #fce7ef;
      border-color: #e1306c;
      color: #b81d54;
    }
    .ig-tp-start-custom {
      display: none;
      align-items: center;
      justify-content: center;
      gap: 8px;
      margin: -6px 0 14px;
      font-size: 13px;
      color: #3a3f4b;
    }
    .ig-tp-start-custom.ig-tp-show {
      display: flex;
    }
    .ig-tp-start-custom .ig-tp-input {
      width: 100px;
      text-align: center;
    }
    .ig-tp-search-wrap {
      position: relative;
      flex: 1 1 200px;
      min-width: 170px;
      display: flex;
      align-items: center;
    }
    .ig-tp-search-wrap .ig-tp-input {
      width: 100%;
      padding-right: 28px;
    }
    .ig-tp-search-clear {
      position: absolute;
      right: 6px;
      appearance: none;
      border: none;
      background: transparent;
      color: #777e8c;
      cursor: pointer;
      font-size: 13px;
      padding: 2px 5px;
      border-radius: 4px;
      display: none;
    }
    .ig-tp-search-clear.ig-tp-show {
      display: inline-block;
    }
    .ig-tp-search-clear:hover {
      background: #eef0f4;
      color: #222;
    }

    .ig-tp-export-wrap {
      position: relative;
    }
    .ig-tp-export-menu {
      position: absolute;
      right: 0;
      top: calc(100% + 6px);
      width: 320px;
      background: #ffffff;
      border: 1px solid #d9dde6;
      border-radius: 10px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18);
      padding: 11px;
      z-index: 20;
      display: none;
      flex-direction: column;
      gap: 8px;
    }
    .ig-tp-export-menu.ig-tp-open {
      display: flex;
    }
    .ig-tp-menu-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .ig-tp-menu-label {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #6b7280;
    }
    .ig-tp-menu-count {
      font-size: 11.5px;
      font-weight: 600;
      color: #b81d54;
    }
    .ig-tp-scope-row {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 4px;
    }
    .ig-tp-scope-btn {
      appearance: none;
      border: 1px solid #d8dce5;
      background: #f8f9fb;
      color: #363c48;
      border-radius: 6px;
      padding: 5px 3px;
      font: 600 11px/1.1 sans-serif;
      cursor: pointer;
      text-align: center;
    }
    .ig-tp-scope-btn.ig-tp-active {
      background: #e1306c;
      border-color: #e1306c;
      color: #ffffff;
    }
    .ig-tp-scope-custom {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: #464d5c;
    }
    .ig-tp-scope-custom input {
      width: 72px;
      padding: 4px 7px;
      font-size: 12px;
      border: 1px solid #d5d9e2;
      border-radius: 6px;
      color: #16181d;
      background: #ffffff;
      outline: none;
    }
    .ig-tp-scope-custom input.ig-tp-active {
      border-color: #e1306c;
      background: #fff7fa;
      box-shadow: 0 0 0 2px rgba(225, 48, 108, 0.14);
    }
    .ig-tp-menu-actions {
      display: flex;
      flex-direction: column;
      gap: 5px;
      padding-top: 6px;
      border-top: 1px solid #eceef3;
    }
    .ig-tp-menu-item {
      appearance: none;
      border: 1px solid transparent;
      background: #f7f8fa;
      color: #1a1e28;
      border-radius: 7px;
      padding: 8px 10px;
      font: 600 12.5px/1.2 sans-serif;
      cursor: pointer;
      text-align: left;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .ig-tp-menu-item:hover, .ig-tp-menu-item:focus-visible {
      background: #eef0f6;
      border-color: #d6dae4;
      outline: none;
    }
    .ig-tp-menu-hint {
      font-size: 11px;
      font-weight: 500;
      color: #6c7382;
    }
    .ig-tp-menu-help {
      background: #f8f9fc;
      border: 1px solid #e4e7f0;
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 11.5px;
      line-height: 1.42;
      color: #4a5160;
      min-height: 76px;
    }
    .ig-tp-menu-help-title {
      font-weight: 700;
      color: #1f2430;
      margin-bottom: 3px;
    }
    .ig-tp-eng-badge {
      color: #b81d54;
    }

    .ig-tp-status-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 18px;
      background: #fafbfc;
      border-bottom: 1px solid #eceef3;
      font-size: 12.5px;
      color: #555d6d;
      flex-wrap: wrap;
    }
    .ig-tp-status-warn {
      color: #b45309;
      font-weight: 600;
    }
    .ig-tp-progress-track {
      height: 3px;
      width: 100%;
      background: #eef0f4;
      overflow: hidden;
      display: none;
    }
    .ig-tp-progress-track.ig-tp-active {
      display: block;
    }
    .ig-tp-progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #833ab4, #e1306c, #f77737);
      transition: width 0.25s ease;
    }
    .ig-tp-progress-fill.ig-tp-indeterminate {
      width: 35%;
      animation: ig-tp-slide 1.2s ease-in-out infinite;
    }
    @keyframes ig-tp-slide {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(320%); }
    }

    .ig-tp-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px 18px;
      background: #f5f6f9;
    }

    .ig-tp-empty {
      max-width: 520px;
      margin: 34px auto;
      background: #ffffff;
      border: 1px solid #e4e7ee;
      border-radius: 14px;
      padding: 26px 24px;
      text-align: center;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04);
    }
    .ig-tp-empty h3 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 700;
      color: #16181d;
    }
    .ig-tp-empty p {
      margin: 0 0 16px;
      font-size: 13.5px;
      color: #5a6272;
      line-height: 1.5;
    }
    .ig-tp-presets {
      display: flex;
      justify-content: center;
      gap: 7px;
      flex-wrap: wrap;
      margin-bottom: 16px;
    }
    .ig-tp-preset-chip {
      appearance: none;
      border: 1px solid #d5d9e2;
      background: #f8f9fb;
      color: #2d323e;
      border-radius: 999px;
      padding: 6px 13px;
      font: 600 12.5px/1.2 sans-serif;
      cursor: pointer;
    }
    .ig-tp-preset-chip.ig-tp-active {
      background: #fce7ef;
      border-color: #e1306c;
      color: #b81d54;
    }
    .ig-tp-empty-note {
      margin-top: 14px;
      font-size: 12px;
      color: #777f90;
    }

    .ig-tp-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(215px, 1fr));
      gap: 14px;
    }
    .ig-tp-card {
      background: #ffffff;
      border: 1px solid #e3e6ee;
      border-radius: 10px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      content-visibility: auto; /* cards off screen cost nothing until you scroll to them */
      contain-intrinsic-size: auto 390px;
      transition: box-shadow 0.15s ease, transform 0.15s ease;
    }
    .ig-tp-card:hover {
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.08);
      transform: translateY(-1px);
    }
    .ig-tp-thumb-link {
      position: relative;
      display: block;
      width: 100%;
      aspect-ratio: 1;
      background: #eceef3;
      overflow: hidden;
    }
    .ig-tp-thumb {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .ig-tp-rank-badge {
      position: absolute;
      top: 8px;
      left: 8px;
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      color: #ffffff;
      background: rgba(20, 22, 28, 0.86);
    }
    .ig-tp-rank-top {
      background: linear-gradient(135deg, #e1306c, #f77737);
    }
    .ig-tp-type-badge {
      position: absolute;
      top: 8px;
      right: 8px;
      padding: 3px 7px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
      color: #ffffff;
      background: rgba(20, 22, 28, 0.72);
    }

    .ig-tp-card-info {
      padding: 10px 11px 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      flex: 1;
    }
    .ig-tp-metrics {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 10px;
      font-size: 12.5px;
      font-weight: 600;
      color: #1f2430;
    }
    .ig-tp-date {
      font-size: 11.5px;
      color: #747c8c;
    }
    .ig-tp-caption {
      font-size: 12px;
      color: #464d5c;
      line-height: 1.4;
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: break-word;
      min-height: 34px;
    }
    .ig-tp-caption-empty {
      color: #9aa1b0;
      font-style: italic;
    }
    .ig-tp-card-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 8px 11px 10px;
      border-top: 1px solid #f0f2f6;
      background: #fcfcfd;
    }
    .ig-tp-card-btn {
      appearance: none;
      border: 1px solid #dce0e8;
      background: #ffffff;
      color: #2c313d;
      border-radius: 6px;
      padding: 5px 8px;
      font: 600 11.5px/1.1 sans-serif;
      cursor: pointer;
    }
    .ig-tp-card-btn:hover:not(:disabled) {
      background: #f2f4f8;
    }
    .ig-tp-card-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .ig-tp-open-link {
      text-decoration: none;
      color: #e1306c;
      font-weight: 600;
      font-size: 12px;
      padding: 4px 6px;
      border-radius: 6px;
    }
    .ig-tp-open-link:hover {
      background: #fceef3;
    }

    /* Human, non-intrusive Ko-fi support footer */
    .ig-tp-footer {
      border-top: 1px solid #e6e8ee;
      background: #ffffff;
      padding: 10px 18px;
    }
    .ig-tp-kofi-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: linear-gradient(90deg, #fff8f2 0%, #fff4f8 100%);
      border: 1px solid #f4d8e2;
      border-radius: 10px;
      padding: 10px 14px;
      flex-wrap: wrap;
    }
    .ig-tp-kofi-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: 12.5px;
      color: #3a3f4b;
      flex: 1 1 280px;
    }
    .ig-tp-kofi-title {
      font-weight: 700;
      color: #1f2430;
    }
    .ig-tp-kofi-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    #ig-tp-backdrop a.ig-tp-kofi-link,
    #ig-tp-backdrop a.ig-tp-kofi-link:visited {
      text-decoration: none;
      background: #0b66a3;
      color: #ffffff !important;
      font-weight: 700;
      font-size: 12.5px;
      padding: 7px 13px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      border: 1px solid #084e7d;
      transition: background 0.12s ease, transform 0.12s ease;
    }
    #ig-tp-backdrop a.ig-tp-kofi-link:hover,
    #ig-tp-backdrop a.ig-tp-kofi-link:focus-visible {
      background: #084e7d;
      color: #ffffff !important;
      text-decoration: none;
    }
    .ig-tp-kofi-dismiss {
      appearance: none;
      border: none;
      background: transparent;
      color: #828999;
      cursor: pointer;
      font-size: 14px;
      padding: 4px 6px;
      border-radius: 6px;
    }
    .ig-tp-kofi-dismiss:hover {
      background: rgba(0, 0, 0, 0.06);
      color: #333;
    }
    .ig-tp-footer-mini {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11.5px;
      color: #7b8291;
      gap: 10px;
      flex-wrap: wrap;
    }
    #ig-tp-backdrop .ig-tp-footer-mini a,
    #ig-tp-backdrop .ig-tp-footer-mini a:visited {
      color: #0b66a3 !important;
      text-decoration: none;
      font-weight: 700;
    }
    #ig-tp-backdrop .ig-tp-footer-mini a:hover {
      color: #084e7d !important;
      text-decoration: underline;
    }
  `;

  // Injects the stylesheet once, however many times the panel is opened.
  function ensureStyles() {
    if (document.getElementById('ig-tp-styles')) return;
    const style = document.createElement('style');
    style.id = 'ig-tp-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  // Post types stay English in data (CSV/JSON); this is only the on-screen name
  const TYPE_LABEL_KEYS = { Photo: 'ig_type_photo', Video: 'ig_type_video', Carousel: 'ig_type_carousel' };
  function typeLabel(type) {
    return t(TYPE_LABEL_KEYS[type] || 'ig_type_photo');
  }

  // Shorthand for creating an element. textContent is used on purpose: captions are never parsed as HTML.
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // ---------- Application State ----------
  const ALL_MEDIA_TYPES = ['Photo', 'Video', 'Carousel'];
  // How many cards are drawn at once (thousands of cards make the panel wheeze), and how long to wait
  // after the last keystroke before searching.
  const RENDER_STEP = 200;
  const SEARCH_DEBOUNCE_MS = 150;

  let currentProfile = null;
  let scannedUsername = null;
  let posts = [];
  // Incremental scan cache for the active profile so raising 50 -> 70 fetches only 20 more.
  let scanCacheUsername = null;
  let scanCachePosts = [];
  let scanCacheCursor = null;
  let scanCacheHasMore = true;
  let scanCacheSeen = new Set();
  let scanning = false;
  let stopRequested = false;
  let scanRunId = 0;

  // User choices. They survive closing and reopening the panel, so you do not have to start over.
  let selectedLimit = '200'; // '50' | '100' | '200' | '500' | '1000' | 'custom' | 'all'
  let customScanCount = 300;
  let selectedSort = 'likes';
  let selectedTypes = new Set(); // Empty set = all media types combined
  let searchQuery = '';
  let searchTimer = null;
  let renderLimit = RENDER_STEP; // Max cards drawn at once; "Show more" raises it
  let exportScope = '25'; // '5' | '10' | '25' | '50' | 'all' | 'custom'
  let customExportCount = 15;
  let hoveredExportKind = null;
  let btnHidden = readPref(STORAGE_KEYS.btnHidden);
  let kofiDismissed = readPref(STORAGE_KEYS.kofiDismissed);

  // DOM references
  let launcher = null;
  let backdrop = null;
  let limitSelect = null;
  let customLimitInput = null;
  let startBtn = null;
  let freshBtn = null;
  let stopBtn = null;
  let sortSelect = null;
  let typePillButtons = [];
  let searchInput = null;
  let searchClearBtn = null;
  let copyAllBtn = null;
  let exportBtn = null;
  let exportMenu = null;
  let exportCountBadge = null;
  let exportCustomInput = null;
  let exportHelpTitle = null;
  let exportHelpBody = null;
  let scopeButtons = [];
  let statusTextEl = null;
  let countTextEl = null;
  let progressTrack = null;
  let progressFill = null;
  let bodyArea = null;
  let footerArea = null;

  // ---------- Floating Launcher (Profiles Only, Away from Chat) ----------
  // Draws the floating button (or its edge tab when hidden). Only shown on profile pages and not while the panel is open.
  function renderLauncher() {
    if (!document.body) return;
    ensureStyles();
    if (!launcher) {
      launcher = el('div');
      launcher.id = 'ig-tp-launcher';
      document.body.appendChild(launcher);
    }

    const shouldShow = Boolean(currentProfile) && !backdrop;
    launcher.classList.toggle('ig-tp-visible', shouldShow);
    launcher.classList.toggle('ig-tp-collapsed', btnHidden);
    launcher.replaceChildren();

    if (!shouldShow) return;

    if (btnHidden) {
      const tab = el('button', 'ig-tp-edge-tab', '‹ 🔥');
      tab.type = 'button';
      tab.title = t('ig_launcher_show');
      tab.setAttribute('aria-label', t('ig_launcher_show'));
      tab.onclick = () => {
        btnHidden = false;
        writePref(STORAGE_KEYS.btnHidden, false);
        renderLauncher();
      };
      launcher.appendChild(tab);
      return;
    }

    const pill = el('div', 'ig-tp-pill');

    const openBtn = el('button', 'ig-tp-open-btn', t('ig_brand'));
    openBtn.type = 'button';
    openBtn.title = t('ig_launcher_open_title', currentProfile);
    openBtn.onclick = () => {
      const u = getProfileUsername();
      if (u) openPanel(u);
    };

    const hideBtn = el('button', 'ig-tp-hide-btn', '✕');
    hideBtn.type = 'button';
    hideBtn.title = t('ig_launcher_hide_title');
    hideBtn.setAttribute('aria-label', t('ig_launcher_hide_aria'));
    hideBtn.onclick = (e) => {
      e.stopPropagation();
      btnHidden = true;
      writePref(STORAGE_KEYS.btnHidden, true);
      renderLauncher();
    };

    pill.append(openBtn, hideBtn);
    launcher.appendChild(pill);
  }

  // ---------- Filtering & Sorting ----------
  // Simple engagement score: likes + 3 x comments. Views are left out so photos and videos compete fairly.
  function engagementScore(p) {
    return Math.max(0, p.likes) + p.comments * 3;
  }

  // Turns the chosen preset into a number; falls back to 200 if the custom field holds nonsense.
  function resolveScanLimit() {
    if (selectedLimit === 'all') return Infinity;
    if (selectedLimit === 'custom') {
      const n = parseInt(customScanCount, 10);
      return Number.isFinite(n) && n > 0 ? n : 200;
    }
    return parseInt(selectedLimit, 10) || 200;
  }

  // English label for the active type filter. It goes into the JSON export, so it is not translated.
  function getActiveTypesLabel() {
    if (selectedTypes.size === 0) return 'All types';
    return ALL_MEDIA_TYPES
      .filter((t) => selectedTypes.has(t))
      .map((t) => `${t}s`)
      .join(' + ');
  }

  // Highlights the active type pills. An empty selection means "All".
  function syncTypePillsUI() {
    const isAll = selectedTypes.size === 0;
    typePillButtons.forEach((btn) => {
      const t = btn.dataset.type;
      const active = t === 'all' ? isAll : selectedTypes.has(t);
      btn.classList.toggle('ig-tp-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  // Pills combine: Photos + Videos works. Selecting every type is the same as "All", so it resets.
  function toggleMediaType(type) {
    if (type === 'all') {
      selectedTypes.clear();
    } else {
      if (selectedTypes.has(type)) {
        selectedTypes.delete(type);
      } else {
        selectedTypes.add(type);
        if (selectedTypes.size === ALL_MEDIA_TYPES.length) {
          selectedTypes.clear();
        }
      }
    }
    syncTypePillsUI();
    renderLimit = RENDER_STEP;
    renderPosts();
  }

  // The single source of truth for what is shown AND exported: type filter, search terms (all must match), then sort.
  function getFilteredSortedPosts() {
    const terms = normalizeSearch(searchQuery).trim().split(/\s+/).filter(Boolean);
    const filtered = posts.filter((p) => {
      if (selectedTypes.size > 0 && !selectedTypes.has(p.type)) return false;
      if (terms.length > 0 && !terms.every((t) => p.searchText.includes(t))) return false;
      return true;
    });

    filtered.sort((a, b) => {
      if (selectedSort === 'engagement') {
        return (engagementScore(b) - engagementScore(a)) || (b.likes - a.likes) || (b.comments - a.comments);
      }
      if (selectedSort === 'likes') return (b.likes - a.likes) || (b.comments - a.comments);
      if (selectedSort === 'comments') return (b.comments - a.comments) || (b.likes - a.likes);
      if (selectedSort === 'views') return (b.views - a.views) || (b.likes - a.likes);
      if (selectedSort === 'date_asc') return a.ts - b.ts;
      return b.ts - a.ts; // date_desc
    });

    return filtered;
  }

  // Applies the export size (Top 5, Top 25, custom, all) to an already sorted list.
  function getScopedPosts(list) {
    if (exportScope === 'all') return list;
    const raw = exportScope === 'custom' ? customExportCount : exportScope;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? list.slice(0, n) : list;
  }

  // Text for the help box in the export menu, explaining what each option will produce.
  function getExportHelpInfo(kind) {
    const filtered = getFilteredSortedPosts();
    const slice = getScopedPosts(filtered);
    const count = slice.length;
    const scopePhrase = exportScope === 'all'
      ? t(count === 1 ? 'ig_scope_all_one' : 'ig_scope_all_many', formatNumber(count))
      : t(count === 1 ? 'ig_scope_top_one' : 'ig_scope_top_many', formatNumber(count));

    const helpKeys = {
      csv: ['ig_help_csv_title', 'ig_help_csv_body'],
      json: ['ig_help_json_title', 'ig_help_json_body'],
      txt: ['ig_help_txt_title', 'ig_help_txt_body'],
      copy: ['ig_help_copy_title', 'ig_help_copy_body'],
    };
    if (helpKeys[kind]) {
      return {
        title: t(helpKeys[kind][0], scopePhrase),
        body: t(helpKeys[kind][1], scopePhrase),
      };
    }
    return {
      title: t('ig_help_default_title', scopePhrase),
      body: t('ig_help_default_body'),
    };
  }

  // Keeps the export menu in step with the current scope, counts and hovered option.
  function updateExportMenuUI() {
    if (!exportMenu) return;
    const filtered = getFilteredSortedPosts();
    const slice = getScopedPosts(filtered);

    if (exportCountBadge) {
      exportCountBadge.textContent = exportScope === 'all'
        ? t('ig_export_badge_all', formatNumber(slice.length))
        : t('ig_export_badge_top', formatNumber(slice.length), formatNumber(filtered.length));
    }
    scopeButtons.forEach((b) => {
      b.classList.toggle('ig-tp-active', b.dataset.scope === exportScope);
    });
    if (exportCustomInput) {
      exportCustomInput.classList.toggle('ig-tp-active', exportScope === 'custom');
    }
    const info = getExportHelpInfo(hoveredExportKind);
    if (exportHelpTitle) exportHelpTitle.textContent = info.title;
    if (exportHelpBody) exportHelpBody.textContent = info.body;
  }

  // One readable block per post, separated by a dashed line. Used by the .txt download and the clipboard.
  function formatCaptionsBlock(list) {
    return list.map((p, idx) => {
      const likesText = p.likes < 0 ? t('ig_txt_likes_hidden') : t('ig_txt_likes', formatNumber(p.likes));
      const viewsText = p.views > 0 ? ` | ${t('ig_txt_views', formatNumber(p.views))}` : '';
      const header = `#${idx + 1} | ${likesText} | ${t('ig_txt_comments', formatNumber(p.comments))}${viewsText} | ${typeLabel(p.type)} | ${formatIsoDate(p.date)}`;
      const captionText = p.caption.trim() || t('ig_txt_no_caption');
      return `${header}\n${p.url}\n${captionText}`;
    }).join('\n' + '-'.repeat(48) + '\n');
  }

  // ---------- Export Actions ----------
  // Builds and downloads the chosen file. CSV headers and JSON keys are deliberately NOT translated,
  // so exports keep working in whatever spreadsheet or script already reads them.
  function runExport(kind) {
    const filtered = getFilteredSortedPosts();
    const slice = getScopedPosts(filtered);
    if (!slice.length) return;

    const userPart = safeFilenamePart(scannedUsername || currentProfile);
    const scopePart = exportScope === 'all' ? `all-${slice.length}` : `top-${slice.length}`;
    const baseName = `instagram-${userPart}-${scopePart}-${selectedSort}`;

    if (kind === 'csv') {
      const rows = [
        ['Rank', 'Post URL', 'Type', 'Date', 'Likes', 'Comments', 'Views', 'Engagement Score', 'Caption'],
      ];
      slice.forEach((p, idx) => {
        rows.push([
          idx + 1,
          p.url,
          p.type,
          formatIsoDate(p.date),
          p.likes < 0 ? 'hidden' : p.likes,
          p.comments,
          p.views,
          engagementScore(p),
          neutralizeFormula(p.caption),
        ]);
      });
      // The BOM makes Excel read the file as UTF-8 instead of mangling every accent.
      const csv = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
      downloadBlob(`${baseName}.csv`, csv, 'text/csv;charset=utf-8');
    } else if (kind === 'json') {
      const payload = {
        username: scannedUsername || currentProfile,
        exportedAt: new Date().toISOString(),
        sort: selectedSort,
        mediaTypeFilter: getActiveTypesLabel(),
        searchQuery: searchQuery.trim(),
        count: slice.length,
        posts: slice.map((p, idx) => ({
          rank: idx + 1,
          code: p.code,
          url: p.url,
          type: p.type,
          date: formatIsoDate(p.date),
          likes: p.likes < 0 ? null : p.likes,
          comments: p.comments,
          views: p.views,
          engagementScore: engagementScore(p),
          caption: p.caption,
        })),
      };
      downloadBlob(`${baseName}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    } else if (kind === 'txt') {
      const txt = formatCaptionsBlock(slice);
      downloadBlob(`${baseName}-captions.txt`, txt, 'text/plain;charset=utf-8');
    }

    closeExportMenu();
  }

  // Copies captions and briefly shows the result on the button that was clicked.
  async function copyCaptionsList(list, triggerBtn, defaultLabel) {
    if (!list.length) return;
    const ok = await copyToClipboard(formatCaptionsBlock(list));
    if (triggerBtn) {
      triggerBtn.textContent = ok ? t('ig_copied_n', list.length) : t('ig_copy_failed');
      setTimeout(() => {
        if (triggerBtn) triggerBtn.textContent = defaultLabel;
      }, 1800);
    }
  }

  function closeExportMenu() {
    if (exportMenu) exportMenu.classList.remove('ig-tp-open');
  }

  // ---------- Panel Rendering ----------
  // Writes the status line; warnings are drawn in amber.
  function setStatus(text, isWarning) {
    if (!statusTextEl) return;
    statusTextEl.textContent = text;
    statusTextEl.classList.toggle('ig-tp-status-warn', Boolean(isWarning));
  }

  // Progress bar: a filling bar for a known total, a sliding stripe for "All posts" (nobody knows the total).
  function updateProgress(loaded, total) {
    if (!progressTrack || !progressFill) return;
    if (!scanning) {
      progressTrack.classList.remove('ig-tp-active');
      progressFill.classList.remove('ig-tp-indeterminate');
      progressFill.style.width = '0%';
      return;
    }
    progressTrack.classList.add('ig-tp-active');
    if (total === Infinity) {
      progressFill.classList.add('ig-tp-indeterminate');
    } else {
      progressFill.classList.remove('ig-tp-indeterminate');
      const pct = Math.min(100, Math.round((loaded / Math.max(1, total)) * 100));
      progressFill.style.width = `${pct}%`;
    }
  }

  // Enables, disables and relabels the toolbar according to the current state (scanning, no posts, no matches).
  function updateControlsState() {
    if (!backdrop) return;
    const hasPosts = posts.length > 0;
    const filteredCount = hasPosts ? getFilteredSortedPosts().length : 0;

    if (limitSelect) limitSelect.disabled = scanning;
    if (customLimitInput) {
      customLimitInput.disabled = scanning;
      customLimitInput.classList.toggle('ig-tp-show', selectedLimit === 'custom');
    }
    if (startBtn) {
      startBtn.disabled = scanning;
      const target = resolveScanLimit();
      const cached = scanCacheUsername === currentProfile ? scanCachePosts.length : 0;
      if (scanning) {
        startBtn.textContent = t('ig_btn_scanning');
      } else if (hasPosts && target > cached && scanCacheHasMore) {
        startBtn.textContent = target === Infinity ? t('ig_btn_load_more_all') : t('ig_btn_load_more', formatNumber(target - cached));
      } else if (hasPosts) {
        startBtn.textContent = t('ig_btn_rescan');
      } else {
        startBtn.textContent = t('ig_btn_start');
      }
    }
    if (freshBtn) {
      freshBtn.style.display = (!scanning && hasPosts) ? 'inline-flex' : 'none';
      freshBtn.disabled = scanning;
    }
    if (stopBtn) {
      stopBtn.style.display = scanning ? 'inline-flex' : 'none';
    }
    if (copyAllBtn) {
      copyAllBtn.disabled = filteredCount === 0;
      copyAllBtn.title = filteredCount > 0
        ? t('ig_copyall_title', formatNumber(filteredCount))
        : t('ig_copyall_title_none');
    }
    if (exportBtn) {
      exportBtn.disabled = filteredCount === 0;
    }
    if (exportMenu && exportMenu.classList.contains('ig-tp-open')) {
      updateExportMenuUI();
    }
    if (searchClearBtn) {
      searchClearBtn.classList.toggle('ig-tp-show', Boolean(searchQuery));
    }
    if (countTextEl) {
      if (!hasPosts) {
        countTextEl.textContent = '';
      } else if (filteredCount === posts.length) {
        countTextEl.textContent = t('ig_count_posts', formatNumber(posts.length));
      } else {
        countTextEl.textContent = t('ig_count_showing', formatNumber(filteredCount), formatNumber(posts.length));
      }
    }
  }

  // Support card on first run; after it is dismissed, a quiet one-line footer takes its place.
  function renderFooter() {
    if (!footerArea) return;
    footerArea.replaceChildren();

    if (!kofiDismissed) {
      const card = el('div', 'ig-tp-kofi-card');

      const textBox = el('div', 'ig-tp-kofi-text');
      textBox.appendChild(
        el('span', 'ig-tp-kofi-title', t('ig_kofi_title'))
      );
      textBox.appendChild(
        el('span', '', t('ig_kofi_text'))
      );

      const actions = el('div', 'ig-tp-kofi-actions');
      const link = el('a', 'ig-tp-kofi-link', t('ig_kofi_link'));
      link.href = KOFI_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      const dismiss = el('button', 'ig-tp-kofi-dismiss', '✕');
      dismiss.type = 'button';
      dismiss.title = t('ig_kofi_dismiss');
      dismiss.setAttribute('aria-label', t('ig_kofi_dismiss'));
      dismiss.onclick = () => {
        kofiDismissed = true;
        writePref(STORAGE_KEYS.kofiDismissed, true);
        renderFooter();
      };

      actions.append(link, dismiss);
      card.append(textBox, actions);
      footerArea.appendChild(card);
    } else {
      const mini = el('div', 'ig-tp-footer-mini');
      mini.appendChild(el('span', '', t('ig_footer_privacy')));
      const supportLink = el('a', '', t('ig_footer_support'));
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.appendChild(supportLink);
      footerArea.appendChild(mini);
    }
  }

  // The welcome screen shown before the first scan: pick a size, press the big button.
  function renderStartScreen(username) {
    const box = el('div', 'ig-tp-empty');
    box.appendChild(el('h3', '', t('ig_start_title', username)));
    box.appendChild(
      el('p', '', t('ig_start_desc'))
    );

    const presetsWrap = el('div', 'ig-tp-presets');
    const presetDefs = [
      ['50', t('ig_n_posts', 50)],
      ['200', t('ig_n_posts', 200)],
      ['500', t('ig_n_posts', 500)],
      ['custom', t('ig_opt_custom')],
      ['all', t('ig_opt_all')],
    ];
    const startCustomRow = el('div', 'ig-tp-start-custom' + (selectedLimit === 'custom' ? ' ig-tp-show' : ''));
    startCustomRow.appendChild(el('span', '', t('ig_start_custom_label')));
    const startCustomInput = el('input', 'ig-tp-input');
    startCustomInput.type = 'number';
    startCustomInput.min = '1';
    startCustomInput.max = '50000';
    startCustomInput.value = String(customScanCount);
    startCustomInput.placeholder = t('ig_start_custom_ph');
    startCustomInput.oninput = () => {
      const n = parseInt(startCustomInput.value, 10);
      if (Number.isFinite(n) && n > 0) {
        customScanCount = n;
        if (customLimitInput) customLimitInput.value = String(n);
      }
    };
    startCustomInput.onkeydown = (e) => {
      if (e.key === 'Enter') startScan(username);
    };
    startCustomRow.appendChild(startCustomInput);

    const chips = [];
    presetDefs.forEach(([val, label]) => {
      const chip = el('button', 'ig-tp-preset-chip' + (selectedLimit === val ? ' ig-tp-active' : ''), label);
      chip.type = 'button';
      chip.onclick = () => {
        selectedLimit = val;
        if (limitSelect) limitSelect.value = val;
        if (customLimitInput) customLimitInput.classList.toggle('ig-tp-show', val === 'custom');
        startCustomRow.classList.toggle('ig-tp-show', val === 'custom');
        chips.forEach((c) => c.classList.toggle('ig-tp-active', c.dataset.val === val));
        if (val === 'custom') startCustomInput.focus();
      };
      chip.dataset.val = val;
      chips.push(chip);
      presetsWrap.appendChild(chip);
    });
    box.append(presetsWrap, startCustomRow);

    const cta = el('button', 'ig-tp-btn ig-tp-btn-primary', t('ig_start_cta'));
    cta.type = 'button';
    cta.style.padding = '10px 22px';
    cta.style.fontSize = '14px';
    cta.onclick = () => startScan(username);
    box.appendChild(cta);

    box.appendChild(
      el(
        'div',
        'ig-tp-empty-note',
        t('ig_start_note')
      )
    );

    bodyArea.replaceChildren(box);
  }

  // Redraws the card grid from scratch. Only the first renderLimit cards are built; the rest wait behind "Show more".
  function renderPosts() {
    if (!bodyArea) return;
    updateControlsState();

    if (posts.length === 0) {
      if (!scanning) {
        renderStartScreen(scannedUsername || currentProfile || 'profile');
      }
      return;
    }

    const list = getFilteredSortedPosts();
    if (list.length === 0) {
      const empty = el('div', 'ig-tp-empty');
      empty.appendChild(el('h3', '', t('ig_none_title')));
      empty.appendChild(
        el('p', '', t('ig_none_desc'))
      );
      const resetBtn = el('button', 'ig-tp-btn', t('ig_clear_filters'));
      resetBtn.type = 'button';
      resetBtn.onclick = () => {
        searchQuery = '';
        selectedTypes.clear();
        if (searchInput) searchInput.value = '';
        syncTypePillsUI();
        renderLimit = RENDER_STEP;
        renderPosts();
      };
      empty.appendChild(resetBtn);
      bodyArea.replaceChildren(empty);
      return;
    }

    const grid = el('div', 'ig-tp-grid');
    const frag = document.createDocumentFragment();

    list.slice(0, renderLimit).forEach((p, idx) => {
      const card = el('article', 'ig-tp-card');

      const thumbLink = el('a', 'ig-tp-thumb-link');
      thumbLink.href = p.url;
      thumbLink.target = '_blank';
      thumbLink.rel = 'noopener noreferrer';
      thumbLink.title = p.caption ? p.caption.slice(0, 400) : t('ig_card_open_post');

      if (p.thumb) {
        const img = el('img', 'ig-tp-thumb');
        img.src = p.thumb;
        img.alt = t('ig_card_alt', idx + 1);
        img.loading = 'lazy';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        thumbLink.appendChild(img);
      }

      const rankBadge = el(
        'span',
        'ig-tp-rank-badge' + (idx < 3 ? ' ig-tp-rank-top' : ''),
        `#${idx + 1}`
      );
      const typeBadge = el('span', 'ig-tp-type-badge', typeLabel(p.type));
      thumbLink.append(rankBadge, typeBadge);

      const info = el('div', 'ig-tp-card-info');

      const metrics = el('div', 'ig-tp-metrics');
      metrics.appendChild(
        el('span', '', `❤️ ${p.likes < 0 ? t('ig_likes_hidden') : formatNumber(p.likes)}`)
      );
      metrics.appendChild(el('span', '', `💬 ${formatNumber(p.comments)}`));
      if (p.views > 0) {
        metrics.appendChild(el('span', '', `▶️ ${formatNumber(p.views)}`));
      }
      if (selectedSort === 'engagement') {
        const engEl = el('span', 'ig-tp-eng-badge', `⚡ ${formatNumber(engagementScore(p))}`);
        engEl.title = t('ig_eng_title');
        metrics.appendChild(engEl);
      }

      const dateEl = el('div', 'ig-tp-date', formatDate(p.date));

      const hasCaption = Boolean(p.caption && p.caption.trim());
      const capEl = el(
        'div',
        'ig-tp-caption' + (hasCaption ? '' : ' ig-tp-caption-empty'),
        hasCaption ? p.caption.trim() : t('ig_card_no_caption')
      );
      if (hasCaption) capEl.title = p.caption;

      info.append(metrics, dateEl, capEl);

      const actions = el('div', 'ig-tp-card-actions');
      const copyBtn = el('button', 'ig-tp-card-btn', hasCaption ? t('ig_card_copy') : t('ig_card_no_caption'));
      copyBtn.type = 'button';
      copyBtn.disabled = !hasCaption;
      copyBtn.onclick = async () => {
        const ok = await copyToClipboard(p.caption);
        copyBtn.textContent = ok ? t('ig_card_copied') : t('ig_copy_failed');
        setTimeout(() => {
          copyBtn.textContent = t('ig_card_copy');
        }, 1600);
      };

      const openLink = el('a', 'ig-tp-open-link', t('ig_card_open'));
      openLink.href = p.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';

      actions.append(copyBtn, openLink);
      card.append(thumbLink, info, actions);
      frag.appendChild(card);
    });

    grid.appendChild(frag);
    bodyArea.replaceChildren(grid);

    if (list.length > renderLimit) {
      const more = el('button', 'ig-tp-btn ig-tp-show-more', t('ig_show_more', formatNumber(Math.min(RENDER_STEP, list.length - renderLimit)), formatNumber(renderLimit), formatNumber(list.length)));
      more.type = 'button';
      more.onclick = () => {
        const top = bodyArea.scrollTop;
        renderLimit += RENDER_STEP;
        renderPosts();
        bodyArea.scrollTop = top;
      };
      bodyArea.appendChild(more);
    }
  }

  // ---------- Scanning Loop ----------
  // Walks through the profile page by page. Keeps the collected posts and GraphQL cursor for the
  // active profile so raising the target from 50 to 70 only fetches the extra 20 instead of starting
  // from zero. Pass forceFresh=true to wipe the cache and rescan from the top.
  function resetScanCache(username) {
    scanCacheUsername = username || null;
    scanCachePosts = [];
    scanCacheCursor = null;
    scanCacheHasMore = true;
    scanCacheSeen = new Set();
  }

  async function startScan(username, forceFresh = false) {
    const runId = ++scanRunId;
    scannedUsername = username;
    const isSameProfile = scanCacheUsername === username && !forceFresh;
    if (!isSameProfile) {
      resetScanCache(username);
    }

    const total = resolveScanLimit();
    const totalLabel = total === Infinity ? t('ig_opt_all') : formatNumber(total);
    const alreadyLoaded = scanCachePosts.length;

    // Fast path: we already fetched at least this many posts on the same profile.
    if (isSameProfile && alreadyLoaded > 0 && ((total !== Infinity && alreadyLoaded >= total) || !scanCacheHasMore)) {
      posts = total === Infinity ? scanCachePosts.slice() : scanCachePosts.slice(0, total);
      renderLimit = RENDER_STEP;
      scanning = false;
      stopRequested = false;
      updateProgress(posts.length, total === Infinity ? posts.length : total);
      const hiddenNote = posts.some((p) => p.likes < 0) ? t('ig_status_hidden_note') : '';
      const msgKey = !scanCacheHasMore && (total === Infinity || alreadyLoaded < total)
        ? 'ig_status_all_already'
        : 'ig_status_reused';
      setStatus(t(msgKey, formatNumber(posts.length)) + hiddenNote, false);
      renderPosts();
      updateControlsState();
      return;
    }

    const resuming = isSameProfile && alreadyLoaded > 0 && scanCacheHasMore && Boolean(scanCacheCursor);
    renderLimit = RENDER_STEP;
    scanning = true;
    stopRequested = false;

    if (resuming) {
      posts = scanCachePosts.slice();
      setStatus(t('ig_status_resuming', formatNumber(alreadyLoaded), totalLabel, username), false);
      updateProgress(alreadyLoaded, total);
      renderPosts();
    } else {
      posts = [];
      setStatus(t('ig_status_starting', username, totalLabel), false);
      updateProgress(0, total);
      const loadingBox = el('div', 'ig-tp-empty');
      loadingBox.appendChild(el('h3', '', t('ig_loading_title', username)));
      loadingBox.appendChild(el('p', '', t('ig_loading_desc')));
      bodyArea.replaceChildren(loadingBox);
    }
    updateControlsState();

    try {
      const seen = scanCacheSeen;
      const scanned = scanCachePosts;
      let cursor = scanCacheCursor;
      let painted = resuming ? Date.now() : 0; // when the grid was last drawn

      while (!stopRequested && runId === scanRunId && scanned.length < total) {
        const page = await graphqlPosts(username, cursor);
        if (runId !== scanRunId) return;

        let added = 0;
        for (const it of page.items) {
          if (it.code && !seen.has(it.code)) {
            seen.add(it.code);
            scanned.push(toPost(it));
            added++;
          }
        }

        const hasMore = Boolean(page.more && page.cursor && page.cursor !== cursor && (page.items.length || added > 0));
        scanCacheCursor = page.cursor || cursor;
        scanCacheHasMore = hasMore;

        posts = total === Infinity ? scanned.slice() : scanned.slice(0, total);
        updateProgress(scanned.length, total);
        setStatus(
          total === Infinity
            ? t('ig_status_scanning_all', formatNumber(scanned.length))
            : t('ig_status_scanning', formatNumber(Math.min(scanned.length, total)), totalLabel),
          false
        );

        // Redrawing 200 cards for every 12 new posts is how a long scan starts to stutter.
        if (posts.length > 0 && (posts.length < 30 || Date.now() - painted > 4000)) {
          renderPosts();
          painted = Date.now();
        }

        if (!hasMore) {
          break;
        }
        cursor = page.cursor;

        if (!stopRequested && scanned.length < total) {
          await sleep(DELAY_MS);
        }
      }

      if (runId !== scanRunId) return;

      posts = total === Infinity ? scanCachePosts.slice() : scanCachePosts.slice(0, total);

      scanning = false;
      updateProgress(posts.length, total);

      if (posts.length === 0) {
        setStatus(t('ig_status_none'), true);
      } else {
        const hiddenNote = posts.some((p) => p.likes < 0)
          ? t('ig_status_hidden_note')
          : '';
        const stoppedNote = stopRequested ? t('ig_status_stopped_note') : '';
        setStatus(t('ig_status_done', formatNumber(posts.length), stoppedNote + hiddenNote), false);
      }

      renderPosts();
    } catch (err) {
      if (runId !== scanRunId) return;
      scanning = false;
      if (scanCachePosts.length > 0) posts = scanCachePosts.slice();
      updateProgress(posts.length, total === Infinity ? Math.max(1, posts.length) : total);
      const msg = err && err.message ? err.message : t('ig_err_fetch_failed');
      setStatus(
        `⚠️ ${msg}` + (posts.length ? t('ig_status_kept', formatNumber(posts.length)) : ''),
        true
      );
      renderPosts();
    }
  }

  // ---------- Panel Lifecycle ----------
  // Closes the panel and cancels any scan in flight (bumping the run id makes it stop talking).
  function closePanel() {
    clearTimeout(searchTimer);
    stopRequested = true;
    scanning = false;
    scanRunId++;
    if (backdrop) {
      backdrop.remove();
      backdrop = null;
    }
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('click', onDocumentClick);
    renderLauncher();
  }

  // Escape closes the export menu first, then the panel, like a polite dialog.
  function onKeyDown(e) {
    if (e.key === 'Escape') {
      if (exportMenu && exportMenu.classList.contains('ig-tp-open')) {
        closeExportMenu();
      } else {
        closePanel();
      }
    }
  }

  // Click outside the export menu to close it.
  function onDocumentClick(e) {
    if (exportMenu && exportMenu.classList.contains('ig-tp-open')) {
      const wrap = exportBtn && exportBtn.parentElement;
      if (wrap && !wrap.contains(e.target)) {
        closeExportMenu();
      }
    }
  }

  // Builds the whole panel: header, toolbar, status bar, body and footer, then wires up the events.
  function openPanel(username) {
    ensureStyles();

    // Reset cached posts if user switched to another profile
    if (scannedUsername && scannedUsername !== username) {
      posts = [];
      scannedUsername = null;
      resetScanCache(null);
      searchQuery = '';
      selectedTypes.clear();
    }

    if (backdrop) closePanel();

    backdrop = el('div');
    backdrop.id = 'ig-tp-backdrop';
    backdrop.onclick = (e) => {
      if (e.target === backdrop && !scanning) closePanel();
    };

    const panel = el('section');
    panel.id = 'ig-tp-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', t('ig_panel_aria', username));

    // --- Header ---
    const header = el('div', 'ig-tp-header');
    const titleGroup = el('div', 'ig-tp-title-group');
    titleGroup.append(
      el('span', 'ig-tp-brand', t('ig_brand')),
      el('span', 'ig-tp-user-badge', '@' + username)
    );

    const scanControls = el('div', 'ig-tp-scan-controls');

    limitSelect = el('select', 'ig-tp-select');
    limitSelect.title = t('ig_limit_title');
    [
      ['50', t('ig_n_posts', 50)],
      ['100', t('ig_n_posts', 100)],
      ['200', t('ig_n_posts', 200)],
      ['500', t('ig_n_posts', 500)],
      ['1000', t('ig_n_posts', formatNumber(1000))],
      ['custom', t('ig_opt_custom')],
      ['all', t('ig_opt_all')],
    ].forEach(([val, label]) => {
      const opt = el('option', '', label);
      opt.value = val;
      limitSelect.appendChild(opt);
    });
    limitSelect.value = selectedLimit;

    customLimitInput = el('input', 'ig-tp-input ig-tp-custom-limit' + (selectedLimit === 'custom' ? ' ig-tp-show' : ''));
    customLimitInput.type = 'number';
    customLimitInput.min = '1';
    customLimitInput.max = '50000';
    customLimitInput.value = String(customScanCount);
    customLimitInput.placeholder = t('ig_custom_ph');
    customLimitInput.title = t('ig_custom_title');
    customLimitInput.oninput = () => {
      const n = parseInt(customLimitInput.value, 10);
      if (Number.isFinite(n) && n > 0) customScanCount = n;
    };
    customLimitInput.onkeydown = (e) => {
      if (e.key === 'Enter' && !scanning) startScan(username);
    };

    limitSelect.onchange = () => {
      selectedLimit = limitSelect.value;
      customLimitInput.classList.toggle('ig-tp-show', selectedLimit === 'custom');
      if (selectedLimit === 'custom') customLimitInput.focus();
      if (posts.length === 0 && !scanning) renderStartScreen(username);
      else updateControlsState();
    };

    customLimitInput.addEventListener('input', () => updateControlsState());

    startBtn = el('button', 'ig-tp-btn ig-tp-btn-primary', posts.length ? t('ig_btn_rescan') : t('ig_btn_start'));
    startBtn.type = 'button';
    startBtn.onclick = () => startScan(username, false);

    freshBtn = el('button', 'ig-tp-btn ig-tp-btn-icon', '↻');
    freshBtn.type = 'button';
    freshBtn.title = t('ig_btn_fresh_title');
    freshBtn.setAttribute('aria-label', t('ig_btn_fresh_title'));
    freshBtn.style.display = posts.length ? 'inline-flex' : 'none';
    freshBtn.onclick = () => startScan(username, true);

    stopBtn = el('button', 'ig-tp-btn ig-tp-btn-danger', t('ig_btn_stop'));
    stopBtn.type = 'button';
    stopBtn.style.display = 'none';
    stopBtn.onclick = () => {
      stopRequested = true;
      setStatus(t('ig_status_stopping', formatNumber(posts.length)), false);
    };

    const closeBtn = el('button', 'ig-tp-btn ig-tp-btn-icon', '✕');
    closeBtn.type = 'button';
    closeBtn.title = t('ig_close_title');
    closeBtn.setAttribute('aria-label', t('ig_close_aria'));
    closeBtn.onclick = closePanel;

    scanControls.append(limitSelect, customLimitInput, startBtn, freshBtn, stopBtn, closeBtn);
    header.append(titleGroup, scanControls);

    // --- Toolbar (Sort, Combinable Types, Search, Copy Captions, Export) ---
    const toolbar = el('div', 'ig-tp-toolbar');

    sortSelect = el('select', 'ig-tp-select');
    sortSelect.title = t('ig_sort_title');
    [
      ['likes', t('ig_sort_likes')],
      ['engagement', t('ig_sort_engagement')],
      ['comments', t('ig_sort_comments')],
      ['views', t('ig_sort_views')],
      ['date_desc', t('ig_sort_date_desc')],
      ['date_asc', t('ig_sort_date_asc')],
    ].forEach(([val, label]) => {
      const opt = el('option', '', label);
      opt.value = val;
      sortSelect.appendChild(opt);
    });
    sortSelect.value = selectedSort;
    sortSelect.onchange = () => {
      selectedSort = sortSelect.value;
      renderLimit = RENDER_STEP;
      renderPosts();
    };

    const typeGroup = el('div', 'ig-tp-type-group');
    typeGroup.setAttribute('role', 'group');
    typeGroup.setAttribute('aria-label', t('ig_types_aria'));
    typeGroup.title = t('ig_types_title');
    typePillButtons = [];
    [
      ['all', t('ig_pill_all')],
      ['Photo', t('ig_pill_photos')],
      ['Video', t('ig_pill_videos')],
      ['Carousel', t('ig_pill_carousels')],
    ].forEach(([val, label]) => {
      const pillBtn = el('button', 'ig-tp-type-pill', label);
      pillBtn.type = 'button';
      pillBtn.dataset.type = val;
      pillBtn.onclick = () => toggleMediaType(val);
      typePillButtons.push(pillBtn);
      typeGroup.appendChild(pillBtn);
    });
    syncTypePillsUI();

    const searchWrap = el('div', 'ig-tp-search-wrap');
    searchInput = el('input', 'ig-tp-input');
    searchInput.type = 'text';
    searchInput.placeholder = t('ig_search_ph');
    searchInput.value = searchQuery;
    searchInput.oninput = () => {
      searchQuery = searchInput.value;
      updateControlsState();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        renderLimit = RENDER_STEP;
        renderPosts();
      }, SEARCH_DEBOUNCE_MS);
    };
    searchClearBtn = el('button', 'ig-tp-search-clear', '✕');
    searchClearBtn.type = 'button';
    searchClearBtn.title = t('ig_search_clear');
    searchClearBtn.onclick = () => {
      searchQuery = '';
      searchInput.value = '';
      searchInput.focus();
      clearTimeout(searchTimer);
      renderLimit = RENDER_STEP;
      renderPosts();
    };
    searchWrap.append(searchInput, searchClearBtn);

    copyAllBtn = el('button', 'ig-tp-btn', t('ig_copy_captions'));
    copyAllBtn.type = 'button';
    copyAllBtn.title = t('ig_copyall_title_none');
    copyAllBtn.onclick = () => {
      const list = getFilteredSortedPosts();
      copyCaptionsList(list, copyAllBtn, t('ig_copy_captions'));
    };

    // Export Popover with Custom Top # + Live Hover Explanations
    const exportWrap = el('div', 'ig-tp-export-wrap');
    exportBtn = el('button', 'ig-tp-btn', t('ig_export_btn'));
    exportBtn.type = 'button';
    exportBtn.title = t('ig_export_title');

    exportMenu = el('div', 'ig-tp-export-menu');

    const menuHead = el('div', 'ig-tp-menu-head');
    menuHead.appendChild(el('div', 'ig-tp-menu-label', t('ig_export_include')));
    exportCountBadge = el('span', 'ig-tp-menu-count', '');
    menuHead.appendChild(exportCountBadge);
    exportMenu.appendChild(menuHead);

    const scopeRow = el('div', 'ig-tp-scope-row');
    scopeButtons = [];
    [
      ['5', t('ig_scope_top_btn', 5)],
      ['10', t('ig_scope_top_btn', 10)],
      ['25', t('ig_scope_top_btn', 25)],
      ['50', t('ig_scope_top_btn', 50)],
      ['all', t('ig_pill_all')],
    ].forEach(([val, label]) => {
      const sb = el('button', 'ig-tp-scope-btn', label);
      sb.type = 'button';
      sb.dataset.scope = val;
      sb.onclick = () => {
        exportScope = val;
        updateExportMenuUI();
      };
      scopeButtons.push(sb);
      scopeRow.appendChild(sb);
    });
    exportMenu.appendChild(scopeRow);

    const customScopeRow = el('div', 'ig-tp-scope-custom');
    customScopeRow.appendChild(el('span', '', t('ig_export_custom_label')));
    exportCustomInput = el('input');
    exportCustomInput.type = 'number';
    exportCustomInput.min = '1';
    exportCustomInput.max = '50000';
    exportCustomInput.value = String(customExportCount);
    exportCustomInput.placeholder = t('ig_export_custom_ph');
    exportCustomInput.title = t('ig_export_custom_title');
    exportCustomInput.onfocus = () => {
      exportScope = 'custom';
      updateExportMenuUI();
    };
    exportCustomInput.oninput = () => {
      const n = parseInt(exportCustomInput.value, 10);
      if (Number.isFinite(n) && n > 0) {
        customExportCount = n;
        exportScope = 'custom';
        updateExportMenuUI();
      }
    };
    customScopeRow.append(exportCustomInput, el('span', '', t('ig_export_custom_unit')));
    exportMenu.appendChild(customScopeRow);

    const menuActions = el('div', 'ig-tp-menu-actions');
    const makeMenuItem = (kind, label, hint, handler) => {
      const btn = el('button', 'ig-tp-menu-item');
      btn.type = 'button';
      btn.append(el('span', '', label), el('span', 'ig-tp-menu-hint', hint));
      const showHelp = () => {
        hoveredExportKind = kind;
        btn.title = getExportHelpInfo(kind).body;
        updateExportMenuUI();
      };
      btn.onmouseenter = showHelp;
      btn.onfocus = showHelp;
      btn.onclick = handler;
      return btn;
    };

    menuActions.onmouseleave = () => {
      hoveredExportKind = null;
      updateExportMenuUI();
    };

    menuActions.append(
      makeMenuItem('csv', t('ig_menu_csv'), t('ig_menu_csv_hint'), () => runExport('csv')),
      makeMenuItem('json', t('ig_menu_json'), t('ig_menu_json_hint'), () => runExport('json')),
      makeMenuItem('txt', t('ig_menu_txt'), t('ig_menu_txt_hint'), () => runExport('txt')),
      makeMenuItem('copy', t('ig_menu_copy'), t('ig_menu_copy_hint'), () => {
        const slice = getScopedPosts(getFilteredSortedPosts());
        copyCaptionsList(slice, exportBtn, t('ig_export_btn'));
        closeExportMenu();
      })
    );
    exportMenu.appendChild(menuActions);

    const helpBox = el('div', 'ig-tp-menu-help');
    exportHelpTitle = el('div', 'ig-tp-menu-help-title', '');
    exportHelpBody = el('div', '', '');
    helpBox.append(exportHelpTitle, exportHelpBody);
    exportMenu.appendChild(helpBox);

    exportBtn.onclick = (e) => {
      e.stopPropagation();
      const willOpen = !exportMenu.classList.contains('ig-tp-open');
      exportMenu.classList.toggle('ig-tp-open', willOpen);
      if (willOpen) {
        hoveredExportKind = null;
        updateExportMenuUI();
      }
    };

    exportWrap.append(exportBtn, exportMenu);
    toolbar.append(sortSelect, typeGroup, searchWrap, copyAllBtn, exportWrap);

    // --- Progress + Status ---
    progressTrack = el('div', 'ig-tp-progress-track');
    progressFill = el('div', 'ig-tp-progress-fill');
    progressTrack.appendChild(progressFill);

    const statusBar = el('div', 'ig-tp-status-bar');
    statusTextEl = el(
      'span',
      '',
      posts.length
        ? t('ig_status_ready_n', formatNumber(posts.length), username)
        : t('ig_status_ready')
    );
    countTextEl = el('span', '');
    statusBar.append(statusTextEl, countTextEl);

    // --- Body + Footer ---
    bodyArea = el('div', 'ig-tp-body');
    footerArea = el('div', 'ig-tp-footer');

    panel.append(header, toolbar, progressTrack, statusBar, bodyArea, footerArea);
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);

    renderFooter();
    renderPosts();
    renderLauncher();

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('click', onDocumentClick);
  }

  // Instagram never reloads the page when you click around, so we poll the URL twice a second and
  // update the launcher. Not elegant, but hard to break.
  // Lets the toolkit's toolbar button open the panel: it asks, we answer whether a profile is open.
  function registerToolbarListener() {
    const api = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);
    if (!api || !api.runtime || !api.runtime.onMessage) return;
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SAUDALABS_IG_OPEN') return undefined;
      const username = getProfileUsername();
      if (!username) {
        sendResponse({
          opened: false,
          reason: t('ig_toolbar_no_profile'),
        });
        return false;
      }
      openPanel(username);
      sendResponse({ opened: true });
      return false;
    });
  }
  registerToolbarListener();

  // ---------- SPA Route Tracking ----------
  let lastPath = null;

  function syncRoute() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    currentProfile = getProfileUsername();
    renderLauncher();
  }

  // Listeners catch fast navigation; the interval below catches anything sneakier.
  window.addEventListener('popstate', syncRoute);
  window.addEventListener('hashchange', syncRoute);
  setInterval(syncRoute, 500);
  syncRoute();

  // If you read this far, congratulations: you have now seen all of it, and the code has not seen you.
})();
