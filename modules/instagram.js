(() => {
  'use strict';

  if (window.__IG_TOP_POSTS_LOADED__) return;
  window.__IG_TOP_POSTS_LOADED__ = true;

  const KOFI_URL = 'https://ko-fi.com/saudalabs';

  const APP_ID = '936619743392459'; // Public Instagram web app ID
  const POSTS_DOC_ID = '29678261108461971'; // Same GraphQL query used by Instagram's profile grid
  const DELAY_MS = 1500; // Delay between pages to reduce rate-limit risk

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

  const PROFILE_SUBTABS = new Set(['reels', 'tagged', 'channel', 'guides', 'saved', 'reposts']);
  const USERNAME_RE = /^[a-zA-Z0-9._]{1,30}$/;

  // In Firefox content scripts, content.fetch executes with the page's origin and cookies
  const pageFetch = (typeof content !== 'undefined' && content.fetch)
    ? content.fetch.bind(content)
    : (url, opts = {}) => fetch(url, { credentials: 'include', ...opts });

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

  async function graphqlPosts(username, after) {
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
      throw new Error('Instagram rate-limited requests. Please wait a few minutes and try again.');
    }
    if (!r.ok) {
      throw new Error(`Instagram returned error ${r.status}. Make sure you are signed in and the profile is accessible.`);
    }

    const j = await r.json();
    const conn = j && j.data && j.data.xdt_api__v1__feed__user_timeline_graphql_connection;
    if (!conn) {
      const apiMsg = j && j.errors && j.errors[0] && j.errors[0].message;
      throw new Error(
        apiMsg
          ? `Instagram error: ${apiMsg}`
          : 'Unexpected response from Instagram. This profile may be private or require sign-in.'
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

  function toPost(it) {
    const img = it.image_versions2
      || (it.carousel_media && it.carousel_media[0] && it.carousel_media[0].image_versions2);
    const candidates = img && Array.isArray(img.candidates) ? img.candidates : [];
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

  function formatNumber(n) {
    return n.toLocaleString('en-US');
  }

  function formatDate(d) {
    if (!d || Number.isNaN(d.getTime()) || d.getTime() === 0) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function formatIsoDate(d) {
    if (!d || Number.isNaN(d.getTime()) || d.getTime() === 0) return '';
    return d.toISOString().slice(0, 10);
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

  function csvCell(value) {
    const str = String(value ?? '');
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function safeFilenamePart(str) {
    return String(str || 'profile').replace(/[^a-zA-Z0-9._-]/g, '_');
  }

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
      background: rgba(15, 18, 26, 0.62);
      backdrop-filter: blur(2px);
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
      background: rgba(20, 22, 28, 0.78);
      backdrop-filter: blur(2px);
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
    .ig-tp-kofi-link {
      text-decoration: none;
      background: #29abe0;
      color: #ffffff;
      font-weight: 600;
      font-size: 12.5px;
      padding: 7px 12px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      transition: filter 0.12s ease;
    }
    .ig-tp-kofi-link:hover {
      filter: brightness(0.95);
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
    .ig-tp-footer-mini a {
      color: #29abe0;
      text-decoration: none;
      font-weight: 600;
    }
    .ig-tp-footer-mini a:hover {
      text-decoration: underline;
    }
  `;

  function ensureStyles() {
    if (document.getElementById('ig-tp-styles')) return;
    const style = document.createElement('style');
    style.id = 'ig-tp-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // ---------- Application State ----------
  const ALL_MEDIA_TYPES = ['Photo', 'Video', 'Carousel'];

  let currentProfile = null;
  let scannedUsername = null;
  let posts = [];
  let scanning = false;
  let stopRequested = false;
  let scanRunId = 0;

  let selectedLimit = '200'; // '50' | '100' | '200' | '500' | '1000' | 'custom' | 'all'
  let customScanCount = 300;
  let selectedSort = 'likes';
  let selectedTypes = new Set(); // Empty set = all media types combined
  let searchQuery = '';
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
      tab.title = 'Show Top Posts button';
      tab.setAttribute('aria-label', 'Show Top Posts button');
      tab.onclick = () => {
        btnHidden = false;
        writePref(STORAGE_KEYS.btnHidden, false);
        renderLauncher();
      };
      launcher.appendChild(tab);
      return;
    }

    const pill = el('div', 'ig-tp-pill');

    const openBtn = el('button', 'ig-tp-open-btn', '🔥 Top Posts');
    openBtn.type = 'button';
    openBtn.title = `Analyze top posts for @${currentProfile}`;
    openBtn.onclick = () => {
      const u = getProfileUsername();
      if (u) openPanel(u);
    };

    const hideBtn = el('button', 'ig-tp-hide-btn', '✕');
    hideBtn.type = 'button';
    hideBtn.title = 'Hide button (minimizes to right edge)';
    hideBtn.setAttribute('aria-label', 'Hide Top Posts button');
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
  function engagementScore(p) {
    return Math.max(0, p.likes) + p.comments * 3;
  }

  function resolveScanLimit() {
    if (selectedLimit === 'all') return Infinity;
    if (selectedLimit === 'custom') {
      const n = parseInt(customScanCount, 10);
      return Number.isFinite(n) && n > 0 ? n : 200;
    }
    return parseInt(selectedLimit, 10) || 200;
  }

  function getActiveTypesLabel() {
    if (selectedTypes.size === 0) return 'All types';
    return ALL_MEDIA_TYPES
      .filter((t) => selectedTypes.has(t))
      .map((t) => `${t}s`)
      .join(' + ');
  }

  function syncTypePillsUI() {
    const isAll = selectedTypes.size === 0;
    typePillButtons.forEach((btn) => {
      const t = btn.dataset.type;
      const active = t === 'all' ? isAll : selectedTypes.has(t);
      btn.classList.toggle('ig-tp-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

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
    renderPosts();
  }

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

  function getScopedPosts(list) {
    if (exportScope === 'all') return list;
    const raw = exportScope === 'custom' ? customExportCount : exportScope;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? list.slice(0, n) : list;
  }

  function getExportHelpInfo(kind) {
    const filtered = getFilteredSortedPosts();
    const slice = getScopedPosts(filtered);
    const count = slice.length;
    const postWord = count === 1 ? 'post' : 'posts';
    const scopePhrase = exportScope === 'all'
      ? `all ${formatNumber(count)} matching ${postWord}`
      : `the Top ${formatNumber(count)} matching ${postWord}`;

    if (kind === 'csv') {
      return {
        title: `Spreadsheet (.csv) — ${scopePhrase}`,
        body: `Opens directly in Excel or Google Sheets. Includes ${scopePhrase} using your current sort, type filters & search. Columns: Rank, Direct Instagram Link, Type, Date, Likes, Comments, Views, Engagement Score, and full Caption.`,
      };
    }
    if (kind === 'json') {
      return {
        title: `Structured data (.json) — ${scopePhrase}`,
        body: `Best for backups, scripts, or importing into other tools. Includes scan details (username, sort order, active filters, search term) plus ${scopePhrase} with every metric, direct Instagram link, and full caption.`,
      };
    }
    if (kind === 'txt') {
      return {
        title: `Plain text captions (.txt) — ${scopePhrase}`,
        body: `Downloads text only (no images) for ${scopePhrase}. Each post includes rank, likes/comments/views, date, direct Instagram link, and full caption — separated by a dashed line (----).`,
      };
    }
    if (kind === 'copy') {
      return {
        title: `Copy to clipboard (no file) — ${scopePhrase}`,
        body: `Copies ${scopePhrase} straight to your clipboard so you can paste into Docs, Notion, or AI tools. Includes rank, metrics, direct Instagram link, and full caption — separated by a dashed line (----).`,
      };
    }
    return {
      title: `Ready to export ${scopePhrase}`,
      body: 'Hover over any option above to see what kind of file it is, which columns or links are included, and how posts are separated.',
    };
  }

  function updateExportMenuUI() {
    if (!exportMenu) return;
    const filtered = getFilteredSortedPosts();
    const slice = getScopedPosts(filtered);

    if (exportCountBadge) {
      exportCountBadge.textContent = exportScope === 'all'
        ? `All ${formatNumber(slice.length)} matching`
        : `Top ${formatNumber(slice.length)} of ${formatNumber(filtered.length)}`;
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

  function formatCaptionsBlock(list) {
    return list.map((p, idx) => {
      const likesText = p.likes < 0 ? 'Likes: hidden' : `Likes: ${formatNumber(p.likes)}`;
      const viewsText = p.views > 0 ? ` | Views: ${formatNumber(p.views)}` : '';
      const header = `#${idx + 1} | ${likesText} | Comments: ${formatNumber(p.comments)}${viewsText} | ${p.type} | ${formatIsoDate(p.date)}`;
      const captionText = p.caption.trim() || '(no caption)';
      return `${header}\n${p.url}\n${captionText}`;
    }).join('\n' + '-'.repeat(48) + '\n');
  }

  // ---------- Export Actions ----------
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
          p.caption,
        ]);
      });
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

  async function copyCaptionsList(list, triggerBtn, defaultLabel) {
    if (!list.length) return;
    const ok = await copyToClipboard(formatCaptionsBlock(list));
    if (triggerBtn) {
      triggerBtn.textContent = ok ? `✓ Copied ${list.length}` : 'Copy failed';
      setTimeout(() => {
        if (triggerBtn) triggerBtn.textContent = defaultLabel;
      }, 1800);
    }
  }

  function closeExportMenu() {
    if (exportMenu) exportMenu.classList.remove('ig-tp-open');
  }

  // ---------- Panel Rendering ----------
  function setStatus(text, isWarning) {
    if (!statusTextEl) return;
    statusTextEl.textContent = text;
    statusTextEl.classList.toggle('ig-tp-status-warn', Boolean(isWarning));
  }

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
      startBtn.textContent = scanning ? 'Scanning…' : (hasPosts ? 'Rescan' : 'Start Scan');
    }
    if (stopBtn) {
      stopBtn.style.display = scanning ? 'inline-flex' : 'none';
    }
    if (copyAllBtn) {
      copyAllBtn.disabled = filteredCount === 0;
      copyAllBtn.title = filteredCount > 0
        ? `Copy all ${formatNumber(filteredCount)} currently shown posts (rank, stats, direct Instagram link & full caption, separated by dashed lines). Use Export to copy only a custom Top N.`
        : 'Copy captions of currently shown posts';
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
        countTextEl.textContent = `${formatNumber(posts.length)} posts`;
      } else {
        countTextEl.textContent = `Showing ${formatNumber(filteredCount)} of ${formatNumber(posts.length)}`;
      }
    }
  }

  function renderFooter() {
    if (!footerArea) return;
    footerArea.replaceChildren();

    if (!kofiDismissed) {
      const card = el('div', 'ig-tp-kofi-card');

      const textBox = el('div', 'ig-tp-kofi-text');
      textBox.appendChild(
        el('span', 'ig-tp-kofi-title', '☕ 100% free & private — built by an indie maker')
      );
      textBox.appendChild(
        el('span', '', 'Saved you time, or want a feature / custom tweak? Say hi or support development on Ko-fi.')
      );

      const actions = el('div', 'ig-tp-kofi-actions');
      const link = el('a', 'ig-tp-kofi-link', '☕ Support or Request on Ko-fi ↗');
      link.href = KOFI_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      const dismiss = el('button', 'ig-tp-kofi-dismiss', '✕');
      dismiss.type = 'button';
      dismiss.title = 'Dismiss support card';
      dismiss.setAttribute('aria-label', 'Dismiss support card');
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
      mini.appendChild(el('span', '', '100% local in your browser · Zero data collected'));
      const supportLink = el('a', '', '☕ Support or request features on Ko-fi ↗');
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.appendChild(supportLink);
      footerArea.appendChild(mini);
    }
  }

  function renderStartScreen(username) {
    const box = el('div', 'ig-tp-empty');
    box.appendChild(el('h3', '', `Analyze @${username}'s top posts`));
    box.appendChild(
      el('p', '', 'Pick how many recent posts to scan, then sort by likes, comments, or views, search captions, copy text, or export to CSV / JSON.')
    );

    const presetsWrap = el('div', 'ig-tp-presets');
    const presetDefs = [
      ['50', '50 posts'],
      ['200', '200 posts'],
      ['500', '500 posts'],
      ['custom', 'Custom…'],
      ['all', 'All posts'],
    ];
    const startCustomRow = el('div', 'ig-tp-start-custom' + (selectedLimit === 'custom' ? ' ig-tp-show' : ''));
    startCustomRow.appendChild(el('span', '', 'Posts to scan:'));
    const startCustomInput = el('input', 'ig-tp-input');
    startCustomInput.type = 'number';
    startCustomInput.min = '1';
    startCustomInput.max = '50000';
    startCustomInput.value = String(customScanCount);
    startCustomInput.placeholder = 'e.g. 350';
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

    const cta = el('button', 'ig-tp-btn ig-tp-btn-primary', '🔥 Start Scan');
    cta.type = 'button';
    cta.style.padding = '10px 22px';
    cta.style.fontSize = '14px';
    cta.onclick = () => startScan(username);
    box.appendChild(cta);

    box.appendChild(
      el(
        'div',
        'ig-tp-empty-note',
        '100% local & free. "All posts" pauses ~1.5s per 12 posts to avoid Instagram rate limits — you can click Stop anytime.'
      )
    );

    bodyArea.replaceChildren(box);
  }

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
      empty.appendChild(el('h3', '', 'No matching posts'));
      empty.appendChild(
        el('p', '', 'Try a different keyword or switch the media type filter back to "All".')
      );
      const resetBtn = el('button', 'ig-tp-btn', 'Clear filters');
      resetBtn.type = 'button';
      resetBtn.onclick = () => {
        searchQuery = '';
        selectedTypes.clear();
        if (searchInput) searchInput.value = '';
        syncTypePillsUI();
        renderPosts();
      };
      empty.appendChild(resetBtn);
      bodyArea.replaceChildren(empty);
      return;
    }

    const grid = el('div', 'ig-tp-grid');
    const frag = document.createDocumentFragment();

    list.forEach((p, idx) => {
      const card = el('article', 'ig-tp-card');

      const thumbLink = el('a', 'ig-tp-thumb-link');
      thumbLink.href = p.url;
      thumbLink.target = '_blank';
      thumbLink.rel = 'noopener noreferrer';
      thumbLink.title = p.caption ? p.caption.slice(0, 400) : 'Open post on Instagram';

      if (p.thumb) {
        const img = el('img', 'ig-tp-thumb');
        img.src = p.thumb;
        img.alt = `Post #${idx + 1}`;
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        thumbLink.appendChild(img);
      }

      const rankBadge = el(
        'span',
        'ig-tp-rank-badge' + (idx < 3 ? ' ig-tp-rank-top' : ''),
        `#${idx + 1}`
      );
      const typeBadge = el('span', 'ig-tp-type-badge', p.type);
      thumbLink.append(rankBadge, typeBadge);

      const info = el('div', 'ig-tp-card-info');

      const metrics = el('div', 'ig-tp-metrics');
      metrics.appendChild(
        el('span', '', `❤️ ${p.likes < 0 ? 'Hidden' : formatNumber(p.likes)}`)
      );
      metrics.appendChild(el('span', '', `💬 ${formatNumber(p.comments)}`));
      if (p.views > 0) {
        metrics.appendChild(el('span', '', `▶️ ${formatNumber(p.views)}`));
      }
      if (selectedSort === 'engagement') {
        const engEl = el('span', 'ig-tp-eng-badge', `⚡ ${formatNumber(engagementScore(p))}`);
        engEl.title = 'Engagement score = Likes + (Comments × 3). Excludes views so photos & videos rank fairly.';
        metrics.appendChild(engEl);
      }

      const dateEl = el('div', 'ig-tp-date', formatDate(p.date));

      const hasCaption = Boolean(p.caption && p.caption.trim());
      const capEl = el(
        'div',
        'ig-tp-caption' + (hasCaption ? '' : ' ig-tp-caption-empty'),
        hasCaption ? p.caption.trim() : 'No caption'
      );
      if (hasCaption) capEl.title = p.caption;

      info.append(metrics, dateEl, capEl);

      const actions = el('div', 'ig-tp-card-actions');
      const copyBtn = el('button', 'ig-tp-card-btn', hasCaption ? '📋 Copy caption' : 'No caption');
      copyBtn.type = 'button';
      copyBtn.disabled = !hasCaption;
      copyBtn.onclick = async () => {
        const ok = await copyToClipboard(p.caption);
        copyBtn.textContent = ok ? '✓ Copied!' : 'Copy failed';
        setTimeout(() => {
          copyBtn.textContent = '📋 Copy caption';
        }, 1600);
      };

      const openLink = el('a', 'ig-tp-open-link', 'Open ↗');
      openLink.href = p.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';

      actions.append(copyBtn, openLink);
      card.append(thumbLink, info, actions);
      frag.appendChild(card);
    });

    grid.appendChild(frag);
    bodyArea.replaceChildren(grid);
  }

  // ---------- Scanning Loop ----------
  async function startScan(username) {
    const runId = ++scanRunId;
    scannedUsername = username;
    posts = [];
    scanning = true;
    stopRequested = false;

    const total = resolveScanLimit();
    const totalLabel = total === Infinity ? 'All posts' : formatNumber(total);

    setStatus(`Starting scan for @${username} (${totalLabel})…`, false);
    updateProgress(0, total);
    updateControlsState();

    // Clear start screen while first page loads
    const loadingBox = el('div', 'ig-tp-empty');
    loadingBox.appendChild(el('h3', '', `Scanning @${username}…`));
    loadingBox.appendChild(el('p', '', 'Fetching posts directly from Instagram in your browser.'));
    bodyArea.replaceChildren(loadingBox);

    try {
      const seen = new Set();
      let cursor = null;

      while (!stopRequested && runId === scanRunId && posts.length < total) {
        const page = await graphqlPosts(username, cursor);
        if (runId !== scanRunId) return;

        let added = 0;
        for (const it of page.items) {
          if (it.code && !seen.has(it.code)) {
            seen.add(it.code);
            posts.push(toPost(it));
            added++;
          }
        }

        updateProgress(posts.length, total);
        setStatus(
          total === Infinity
            ? `Scanning all posts… ${formatNumber(posts.length)} loaded (click Stop anytime)`
            : `Scanning… ${formatNumber(Math.min(posts.length, total))} / ${totalLabel} posts loaded`,
          false
        );

        if (posts.length > 0) renderPosts();

        if (!page.more || !page.cursor || page.cursor === cursor || (!page.items.length && added === 0)) {
          break;
        }
        cursor = page.cursor;

        if (!stopRequested && posts.length < total) {
          await sleep(DELAY_MS);
        }
      }

      if (runId !== scanRunId) return;

      if (total !== Infinity && posts.length > total) {
        posts = posts.slice(0, total);
      }

      scanning = false;
      updateProgress(posts.length, total);

      if (posts.length === 0) {
        setStatus('No posts found. The profile may have no posts or be private.', true);
      } else {
        const hiddenNote = posts.some((p) => p.likes < 0)
          ? ' · Some posts have likes hidden by the owner'
          : '';
        const stoppedNote = stopRequested ? ' (stopped early)' : '';
        setStatus(`Done: ${formatNumber(posts.length)} posts analyzed${stoppedNote}${hiddenNote}`, false);
      }

      renderPosts();
    } catch (err) {
      if (runId !== scanRunId) return;
      scanning = false;
      updateProgress(0, 1);
      const msg = err && err.message ? err.message : 'Could not fetch posts.';
      setStatus(
        `⚠️ ${msg}` + (posts.length ? ` — showing ${formatNumber(posts.length)} loaded posts.` : ''),
        true
      );
      renderPosts();
    }
  }

  // ---------- Panel Lifecycle ----------
  function closePanel() {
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

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      if (exportMenu && exportMenu.classList.contains('ig-tp-open')) {
        closeExportMenu();
      } else {
        closePanel();
      }
    }
  }

  function onDocumentClick(e) {
    if (exportMenu && exportMenu.classList.contains('ig-tp-open')) {
      const wrap = exportBtn && exportBtn.parentElement;
      if (wrap && !wrap.contains(e.target)) {
        closeExportMenu();
      }
    }
  }

  function openPanel(username) {
    ensureStyles();

    // Reset cached posts if user switched to another profile
    if (scannedUsername && scannedUsername !== username) {
      posts = [];
      scannedUsername = null;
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
    panel.setAttribute('aria-label', `Top Posts for @${username}`);

    // --- Header ---
    const header = el('div', 'ig-tp-header');
    const titleGroup = el('div', 'ig-tp-title-group');
    titleGroup.append(
      el('span', 'ig-tp-brand', '🔥 Top Posts'),
      el('span', 'ig-tp-user-badge', '@' + username)
    );

    const scanControls = el('div', 'ig-tp-scan-controls');

    limitSelect = el('select', 'ig-tp-select');
    limitSelect.title = 'Maximum number of posts to scan';
    [
      ['50', '50 posts'],
      ['100', '100 posts'],
      ['200', '200 posts'],
      ['500', '500 posts'],
      ['1000', '1,000 posts'],
      ['custom', 'Custom…'],
      ['all', 'All posts'],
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
    customLimitInput.placeholder = 'Posts';
    customLimitInput.title = 'Enter any custom number of posts to scan';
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
    };

    startBtn = el('button', 'ig-tp-btn ig-tp-btn-primary', posts.length ? 'Rescan' : 'Start Scan');
    startBtn.type = 'button';
    startBtn.onclick = () => startScan(username);

    stopBtn = el('button', 'ig-tp-btn ig-tp-btn-danger', 'Stop');
    stopBtn.type = 'button';
    stopBtn.style.display = 'none';
    stopBtn.onclick = () => {
      stopRequested = true;
      setStatus(`Stopping… keeping ${formatNumber(posts.length)} loaded posts.`, false);
    };

    const closeBtn = el('button', 'ig-tp-btn ig-tp-btn-icon', '✕');
    closeBtn.type = 'button';
    closeBtn.title = 'Close (Esc)';
    closeBtn.setAttribute('aria-label', 'Close panel');
    closeBtn.onclick = closePanel;

    scanControls.append(limitSelect, customLimitInput, startBtn, stopBtn, closeBtn);
    header.append(titleGroup, scanControls);

    // --- Toolbar (Sort, Combinable Types, Search, Copy Captions, Export) ---
    const toolbar = el('div', 'ig-tp-toolbar');

    sortSelect = el('select', 'ig-tp-select');
    sortSelect.title = 'Sort posts (Best Engagement = Likes + Comments × 3, excluding views so photos & videos rank fairly)';
    [
      ['likes', 'Sort: Most Likes'],
      ['engagement', 'Sort: Best Engagement (Likes + Comments×3)'],
      ['comments', 'Sort: Most Comments'],
      ['views', 'Sort: Most Views'],
      ['date_desc', 'Sort: Newest First'],
      ['date_asc', 'Sort: Oldest First'],
    ].forEach(([val, label]) => {
      const opt = el('option', '', label);
      opt.value = val;
      sortSelect.appendChild(opt);
    });
    sortSelect.value = selectedSort;
    sortSelect.onchange = () => {
      selectedSort = sortSelect.value;
      renderPosts();
    };

    const typeGroup = el('div', 'ig-tp-type-group');
    typeGroup.setAttribute('role', 'group');
    typeGroup.setAttribute('aria-label', 'Filter by media type (combinable)');
    typeGroup.title = 'Click one or more types to combine filters (e.g. Photos + Carousels)';
    typePillButtons = [];
    [
      ['all', 'All'],
      ['Photo', 'Photos'],
      ['Video', 'Videos'],
      ['Carousel', 'Carousels'],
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
    searchInput.placeholder = 'Search captions or #hashtags…';
    searchInput.value = searchQuery;
    searchInput.oninput = () => {
      searchQuery = searchInput.value;
      renderPosts();
    };
    searchClearBtn = el('button', 'ig-tp-search-clear', '✕');
    searchClearBtn.type = 'button';
    searchClearBtn.title = 'Clear search';
    searchClearBtn.onclick = () => {
      searchQuery = '';
      searchInput.value = '';
      searchInput.focus();
      renderPosts();
    };
    searchWrap.append(searchInput, searchClearBtn);

    copyAllBtn = el('button', 'ig-tp-btn', '📋 Copy Captions');
    copyAllBtn.type = 'button';
    copyAllBtn.title = 'Copy captions of currently shown posts';
    copyAllBtn.onclick = () => {
      const list = getFilteredSortedPosts();
      copyCaptionsList(list, copyAllBtn, '📋 Copy Captions');
    };

    // Export Popover with Custom Top # + Live Hover Explanations
    const exportWrap = el('div', 'ig-tp-export-wrap');
    exportBtn = el('button', 'ig-tp-btn', '⬇ Export ▾');
    exportBtn.type = 'button';
    exportBtn.title = 'Choose how many top posts to download or copy (CSV, JSON, or captions)';

    exportMenu = el('div', 'ig-tp-export-menu');

    const menuHead = el('div', 'ig-tp-menu-head');
    menuHead.appendChild(el('div', 'ig-tp-menu-label', 'Include in export'));
    exportCountBadge = el('span', 'ig-tp-menu-count', '');
    menuHead.appendChild(exportCountBadge);
    exportMenu.appendChild(menuHead);

    const scopeRow = el('div', 'ig-tp-scope-row');
    scopeButtons = [];
    [
      ['5', 'Top 5'],
      ['10', 'Top 10'],
      ['25', 'Top 25'],
      ['50', 'Top 50'],
      ['all', 'All'],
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
    customScopeRow.appendChild(el('span', '', 'Or custom Top:'));
    exportCustomInput = el('input');
    exportCustomInput.type = 'number';
    exportCustomInput.min = '1';
    exportCustomInput.max = '50000';
    exportCustomInput.value = String(customExportCount);
    exportCustomInput.placeholder = 'e.g. 15';
    exportCustomInput.title = 'Type any number (e.g. 3, 15, 75) to export that many top posts';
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
    customScopeRow.append(exportCustomInput, el('span', '', 'posts'));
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
      makeMenuItem('csv', '📊 Download CSV', 'Excel / Sheets', () => runExport('csv')),
      makeMenuItem('json', '🧾 Download JSON', 'Structured data', () => runExport('json')),
      makeMenuItem('txt', '📝 Download Captions', '.txt file', () => runExport('txt')),
      makeMenuItem('copy', '📋 Copy Selected Captions', 'Clipboard', () => {
        const slice = getScopedPosts(getFilteredSortedPosts());
        copyCaptionsList(slice, exportBtn, '⬇ Export ▾');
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
        ? `Ready: ${formatNumber(posts.length)} posts loaded for @${username}.`
        : 'Ready to scan. Nothing is sent to external servers.'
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


  function registerToolbarListener() {
    const api = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);
    if (!api || !api.runtime || !api.runtime.onMessage) return;
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SAUDALABS_IG_OPEN') return undefined;
      const username = getProfileUsername();
      if (!username) {
        sendResponse({
          opened: false,
          reason: 'Open any Instagram profile page (instagram.com/username) first.',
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

  window.addEventListener('popstate', syncRoute);
  window.addEventListener('hashchange', syncRoute);
  setInterval(syncRoute, 500);
  syncRoute();
})();
