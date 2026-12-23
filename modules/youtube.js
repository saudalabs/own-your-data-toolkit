(() => {
  // Everything lives in one function scope, so YouTube's own scripts never see our variables
  // and we never trip over theirs. It is the polite way to be a guest on someone else's page.
  'use strict';

  // Injected twice? Then the second copy leaves quietly. Two exporters would just argue.
  if (window.__YT_TRANSCRIPT_EXPORTER_LOADED__) return;
  window.__YT_TRANSCRIPT_EXPORTER_LOADED__ = true;

  // The tip jar. It opens in a new tab and never follows you around.
  const KOFI_URL = 'https://ko-fi.com/saudalabs';

  // localStorage keys for the little preferences we remember (button hidden, timestamps on, ...).
  const STORAGE_KEYS = {
    btnHidden: 'yt_te_btn_hidden',
    btnOff: 'yt_te_btn_off',
    kofiDismissed: 'yt_te_kofi_dismissed',
    includeTimestamps: 'yt_te_include_ts',
    mergeParagraphs: 'yt_te_merge_para',
    removeCues: 'yt_te_rm_cues',
  };

  // In Firefox content scripts, content.fetch runs with the page's origin and cookies
  const rawFetch = (typeof content !== 'undefined' && content.fetch)
    ? content.fetch.bind(content)
    : (url, opts = {}) => fetch(url, { credentials: 'include', ...opts });

  // A request that never answers would leave "Loading" on screen forever, so every fetch gets a deadline.
  // Promise.race instead of AbortController: a signal from our side may not cross into content.fetch on Firefox.
  const pageFetch = (url, opts = {}, timeoutMs = 12000) => Promise.race([
    rawFetch(url, opts),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
  ]);

  // Poor man's pause button, used when waiting for YouTube's panels to appear.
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

  // Browser language, used so big numbers look familiar to the reader.
  function uiLang() {
    try {
      return (i18nApi && i18nApi.getUILanguage()) || navigator.language || 'en-US';
    } catch (_) {
      return 'en-US';
    }
  }

  // Tiny on/off preferences kept in localStorage. Private browsing may refuse; we shrug and carry on.
  function readPref(key, fallback = false) {
    try {
      const v = localStorage.getItem(key);
      if (v === null) return fallback;
      return v === '1';
    } catch (_) {
      return fallback;
    }
  }

  function writePref(key, value) {
    try {
      localStorage.setItem(key, value ? '1' : '0');
    } catch (_) {}
  }

  // Lowercase and strip accents, so searching "cafe" also finds "café" (and nobody has to care).
  function normalizeSearch(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  // The few named HTML entities captions actually use. The list is short because captions are not poetry.
  const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  // Decodes entities with one regex pass instead of building a throw-away HTML document per caption line
  // (a long video has thousands of lines, and the page would feel every one of them).
  // It also avoids parsing text as HTML, which would swallow things like "a<b and c>d".
  function decodeHtmlEntities(str) {
    if (!str) return '';
    let out = String(str);
    if (out.includes('&')) {
      out = out.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos|nbsp));/gi, (m, dec, hex, name) => {
        if (name) return NAMED_ENTITIES[name.toLowerCase()];
        const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
        if (!(code > 0 && code <= 0x10ffff)) return m;
        try {
          return String.fromCodePoint(code);
        } catch (_) {
          return m;
        }
      });
    }
    // Only exact formatting tags go away, so text like "a<b and c>d" survives
    return out.replace(/<\/?[biu]>|<\/?font[^>]*>/gi, '');
  }

  // Decode, drop zero-width spaces, squash whitespace. Captions arrive messier than a desk before an exam.
  function cleanText(str) {
    return decodeHtmlEntities(str)
      .replace(/\u200b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Video id from the address bar: /watch?v=..., /shorts/... or /live/.... Returns null on pages with no video.
  function getVideoId() {
    try {
      const url = new URL(location.href);
      if (url.pathname === '/watch') {
        const v = url.searchParams.get('v');
        if (v && /^[a-zA-Z0-9_-]{6,20}$/.test(v)) return v;
      }
      const shortsMatch = url.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{6,20})/);
      if (shortsMatch) return shortsMatch[1];
      const liveMatch = url.pathname.match(/^\/live\/([a-zA-Z0-9_-]{6,20})/);
      if (liveMatch) return liveMatch[1];
    } catch (_) {}
    return null;
  }

  // Seconds to 1:23 or 1:02:03, the way YouTube shows them.
  function formatTimestamp(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  // SRT is picky: HH:MM:SS,mmm with a comma. Yes, a comma. Do not ask.
  function formatSrtTime(seconds) {
    const msTotal = Math.max(0, Math.round((seconds || 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    const ms = msTotal % 1000;
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
  }

  // The reverse trip: "1:02:03" back to seconds, for lines scraped from YouTube's own panel.
  function parseTimestampToSeconds(str) {
    const parts = String(str || '').trim().split(':').map((p) => Number(p));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 1) return parts[0];
    return 0;
  }

  // Strips characters operating systems dislike in file names and keeps it a sensible length.
  function safeFilename(str) {
    const cleaned = String(str || 'youtube-transcript')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return cleaned || 'youtube-transcript';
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

  // Shorthand for making an element. textContent only, never innerHTML.
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // ---------- Robust JSON extraction helper ----------
  // Pulls a JSON object out of page source after a marker by counting braces and respecting strings.
  // A regex would be shorter, and wrong the first time a caption name contains a curly brace.
  function extractJsonObjectAfter(source, marker) {
    const idx = source.indexOf(marker);
    if (idx === -1) return null;
    const start = source.indexOf('{', idx + marker.length);
    if (start === -1) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(source.slice(start, i + 1));
          } catch (_) {
            return null;
          }
        }
      }
    }
    return null;
  }

  // ---------- Player Response & Caption Tracks Discovery ----------
  // Title and channel as shown on the page, used until YouTube's own data arrives.
  function getMetaFromDom(videoId) {
    const titleEl =
      document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
      document.querySelector('ytd-watch-metadata h1') ||
      document.querySelector('h2.ytd-reel-player-header-renderer') ||
      document.querySelector('meta[name="title"]');
    const title = titleEl
      ? (titleEl.getAttribute('content') || titleEl.textContent || '').trim()
      : document.title.replace(/\s*-\s*YouTube\s*$/i, '').trim();

    const channelEl =
      document.querySelector('#owner #channel-name a') ||
      document.querySelector('ytd-channel-name a') ||
      document.querySelector('link[itemprop="name"]');
    const channel = channelEl
      ? (channelEl.getAttribute('content') || channelEl.textContent || '').trim()
      : '';

    return {
      videoId,
      title: title || t('yt_videoFallback', videoId),
      channel,
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
    };
  }

  // Copies only the plain data we need (caption tracks, title, author) out of YouTube's player response.
  // In Firefox that object lives on the page's side, so copying keeps us out of trouble.
  function clonePlayerTracks(playerResp) {
    if (!playerResp) return null;
    try {
      const vd = playerResp.videoDetails || {};
      const list =
        playerResp.captions &&
        playerResp.captions.playerCaptionsTracklistRenderer &&
        playerResp.captions.playerCaptionsTracklistRenderer.captionTracks;
      const tracks = [];
      if (list && list.length) {
        for (let i = 0; i < list.length; i++) {
          const ct = list[i];
          if (!ct || !ct.baseUrl) continue;
          const nameObj = ct.name || {};
          const label =
            nameObj.simpleText ||
            (nameObj.runs && nameObj.runs[0] && nameObj.runs[0].text) ||
            ct.languageCode ||
            t('yt_unknownTrack');
          tracks.push({
            baseUrl: String(ct.baseUrl),
            languageCode: String(ct.languageCode || ''),
            label: String(label),
            isAuto: ct.kind === 'asr',
            vssId: String(ct.vssId || ''),
          });
        }
      }
      return {
        videoId: vd.videoId ? String(vd.videoId) : '',
        title: vd.title ? String(vd.title) : '',
        channel: vd.author ? String(vd.author) : '',
        tracks,
      };
    } catch (_) {
      return null;
    }
  }

  // Method 1 and 2: ask the player that is already on the page. It is the freshest source after
  // in-page navigation, but it is only reachable through wrappedJSObject, which exists in Firefox.
  function getLivePlayerInfo(expectedVideoId) {
    // Method 1: #movie_player.getPlayerResponse() via wrappedJSObject (always fresh on SPA nav)
    try {
      const player = document.getElementById('movie_player');
      const unwrapped = player && player.wrappedJSObject;
      if (unwrapped && typeof unwrapped.getPlayerResponse === 'function') {
        const resp = unwrapped.getPlayerResponse();
        const info = clonePlayerTracks(resp);
        if (info && info.videoId === expectedVideoId && info.tracks.length > 0) {
          return info;
        }
      }
    } catch (_) {}

    // Method 2: window.wrappedJSObject.ytInitialPlayerResponse
    try {
      const w = window.wrappedJSObject;
      if (w && w.ytInitialPlayerResponse) {
        const info = clonePlayerTracks(w.ytInitialPlayerResponse);
        if (info && info.videoId === expectedVideoId && info.tracks.length > 0) {
          return info;
        }
      }
    } catch (_) {}

    return null;
  }

  // Stays on whichever YouTube host the page is on (www, m, ...), so cookies and cross-origin rules agree.
  function getYtOrigin() {
    return (location && location.hostname && location.hostname.endsWith('youtube.com'))
      ? location.origin
      : 'https://www.youtube.com';
  }

  // Title and channel from YouTube's oEmbed endpoint: same origin, and it always matches the video id asked for,
  // unlike the page's headline, which can still show the previous video right after navigation.
  async function fetchOembedMeta(videoId) {
    try {
      const target = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      const res = await pageFetch(`${getYtOrigin()}/oembed?url=${encodeURIComponent(target)}&format=json`, {}, 8000);
      if (!res.ok) return null;
      const j = await res.json();
      return j && j.title ? { title: String(j.title), channel: String(j.author_name || '') } : null;
    } catch (_) {
      return null;
    }
  }

  // Method 3: download the watch page and cut the player response out of its HTML.
  // Any network failure just means "nothing found", so the next method gets its turn.
  async function fetchWatchPagePlayerInfo(videoId) {
    try {
      const res = await pageFetch(`${getYtOrigin()}/watch?v=${encodeURIComponent(videoId)}`, {
        credentials: 'include',
      });
      if (!res.ok) return null;
      const html = await res.text();
      const markers = [
        'var ytInitialPlayerResponse = ',
        'window["ytInitialPlayerResponse"] = ',
        'ytInitialPlayerResponse = ',
      ];
      for (const m of markers) {
        const obj = extractJsonObjectAfter(html, m);
        if (obj) {
          const info = clonePlayerTracks(obj);
          if (info && info.tracks.length > 0) return info;
        }
      }
    } catch (_) {}
    return null;
  }

  // Method 4: ask YouTube's own player endpoint, pretending to be an Android app first and the web
  // client second. Different clients get different answers, so we try both.
  async function fetchInnertubePlayerInfo(videoId) {
    let apiKey = null;
    let clientVersion = '2.20250201.00.00';
    try {
      const ytcfg = window.wrappedJSObject && window.wrappedJSObject.ytcfg;
      if (ytcfg && typeof ytcfg.get === 'function') {
        apiKey = ytcfg.get('INNERTUBE_API_KEY');
        clientVersion = ytcfg.get('INNERTUBE_CLIENT_VERSION') || clientVersion;
      }
    } catch (_) {}

    // Chromium has no wrappedJSObject, so read the API key from the page's inline scripts instead.
    if (!apiKey) {
      try {
        for (const sc of document.scripts) {
          const txt = sc.textContent || '';
          const mKey = txt.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
          if (mKey) {
            apiKey = mKey[1];
            const mVer = txt.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
            if (mVer) clientVersion = mVer[1];
            break;
          }
        }
      } catch (_) {}
    }

    const ytOrigin = getYtOrigin();
    const endpoint = apiKey
      ? `${ytOrigin}/youtubei/v1/player?key=${encodeURIComponent(apiKey)}`
      : `${ytOrigin}/youtubei/v1/player`;

    const clients = [
      {
        clientName: 'ANDROID',
        clientVersion: '20.10.38',
        androidSdkVersion: 30,
      },
      {
        clientName: 'WEB',
        clientVersion,
      },
    ];

    for (const client of clients) {
      try {
        const res = await pageFetch(endpoint, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            videoId,
            context: { client },
          }),
        });
        if (!res.ok) continue;
        const data = await res.json();
        const info = clonePlayerTracks(data);
        if (info && info.tracks.length > 0) return info;
      } catch (_) {}
    }
    return null;
  }

  // ---------- Caption Track Parsing (json3 + XML) ----------
  // Reads the json3 caption format: events with segments. Plain text, no markup to decode.
  function parseJson3(data) {
    if (!data || !Array.isArray(data.events)) return [];
    const out = [];
    for (const ev of data.events) {
      if (!ev || !Array.isArray(ev.segs)) continue;
      const raw = ev.segs.map((s) => (s && s.utf8 ? s.utf8 : '')).join('');
      const text = cleanText(raw);
      if (!text) continue;
      const start = (ev.tStartMs || 0) / 1000;
      const dur = (ev.dDurationMs || 2500) / 1000;
      out.push({ start, dur, text });
    }
    return mergeDuplicateTimestamps(out);
  }

  // Reads the older XML caption formats (<text> and <p>/<s>). Text can be escaped twice, hence cleanText.
  function parseCaptionXml(xmlText) {
    if (!xmlText || !xmlText.trim()) return [];
    const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
    if (doc.querySelector('parsererror')) return [];
    const out = [];

    const textNodes = doc.querySelectorAll('text');
    if (textNodes.length > 0) {
      textNodes.forEach((node) => {
        const start = parseFloat(node.getAttribute('start') || '0') || 0;
        const dur = parseFloat(node.getAttribute('dur') || '2.5') || 2.5;
        const text = cleanText(node.textContent || '');
        if (text) out.push({ start, dur, text });
      });
      return mergeDuplicateTimestamps(out);
    }

    const pNodes = doc.querySelectorAll('p');
    if (pNodes.length > 0) {
      pNodes.forEach((node) => {
        const startMs = parseFloat(node.getAttribute('t') || '0') || 0;
        const durMs = parseFloat(node.getAttribute('d') || '2500') || 2500;
        const sNodes = node.querySelectorAll('s');
        const raw = sNodes.length > 0
          ? Array.from(sNodes).map((s) => s.textContent || '').join('')
          : (node.textContent || '');
        const text = cleanText(raw);
        if (text) out.push({ start: startMs / 1000, dur: durMs / 1000, text });
      });
      return mergeDuplicateTimestamps(out);
    }

    return [];
  }

  // Drops back-to-back copies of the same line at the same moment (auto-captions love an echo)
  // and adds the normalised text used for searching.
  function mergeDuplicateTimestamps(segments) {
    const result = [];
    for (const seg of segments) {
      const prev = result[result.length - 1];
      if (prev && Math.abs(prev.start - seg.start) < 0.05 && prev.text === seg.text) {
        continue;
      }
      result.push({
        start: seg.start,
        dur: seg.dur > 0 ? seg.dur : 2.5,
        text: seg.text,
        searchText: normalizeSearch(seg.text),
      });
    }
    return result;
  }

  // Downloads one caption track, trying json3, then srv3, then whatever YouTube gives by default.
  // The first format that yields lines wins.
  async function fetchTrackSegments(baseUrl) {
    const cleanBase = baseUrl.replace(/&fmt=[^&]+/g, '');
    const candidates = [
      `${cleanBase}&fmt=json3`,
      `${cleanBase}&fmt=srv3`,
      cleanBase,
    ];

    for (const url of candidates) {
      try {
        const res = await pageFetch(url, { credentials: 'include' });
        if (!res.ok) continue;
        const body = await res.text();
        if (!body || !body.trim()) continue;
        if (body.trim().startsWith('{')) {
          const parsed = parseJson3(JSON.parse(body));
          if (parsed.length > 0) return parsed;
        } else {
          const parsed = parseCaptionXml(body);
          if (parsed.length > 0) return parsed;
        }
      } catch (_) {}
    }
    return [];
  }

  // ---------- Native YouTube Transcript Panel DOM Fallback ----------
  // Last resort: read lines straight from YouTube's transcript panel, in both its old and new markup.
  // Panel lines carry no duration, so each one lasts until the next begins (capped at 10 s).
  function scrapeRenderedTranscriptDom() {
    const out = [];
    const oldSegments = document.querySelectorAll('ytd-transcript-segment-renderer');
    if (oldSegments.length > 0) {
      oldSegments.forEach((seg) => {
        const tsEl = seg.querySelector('.segment-timestamp');
        const txtEl = seg.querySelector('.segment-text, yt-formatted-string.segment-text');
        const text = cleanText(txtEl ? txtEl.textContent : '');
        if (!text) return;
        const start = parseTimestampToSeconds(tsEl ? tsEl.textContent : '0:00');
        out.push({ start, dur: 3, text });
      });
    }

    if (out.length === 0) {
      const newSegments = document.querySelectorAll('transcript-segment-view-model');
      newSegments.forEach((seg) => {
        const tsEl = seg.querySelector('.ytwTranscriptSegmentViewModelTimestamp, [class*="Timestamp"]');
        const txtEl = seg.querySelector('span[role="text"], .yt-core-attributed-string');
        const text = cleanText(txtEl ? txtEl.textContent : '');
        if (!text) return;
        const start = parseTimestampToSeconds(tsEl ? tsEl.textContent : '0:00');
        out.push({ start, dur: 3, text });
      });
    }

    if (out.length === 0) return [];
    // Compute durations from next segment start
    for (let i = 0; i < out.length; i++) {
      if (i + 1 < out.length && out[i + 1].start > out[i].start) {
        out[i].dur = Math.min(10, out[i + 1].start - out[i].start);
      }
      out[i].searchText = normalizeSearch(out[i].text);
    }
    return out;
  }

  // Reads the panel if it is open; otherwise opens the description, presses "Show transcript"
  // (in a few languages) and waits up to about five seconds for lines to show up.
  // YouTube keeps the transcript panel alive across in-page navigation, so lines left from the previous video
  // can still be sitting in the DOM. We fingerprint them when navigation starts and never accept that fingerprint.
  let staleKey = '';
  function panelKey(lines) {
    return lines.length ? `${lines[0].text}|${lines[lines.length - 1].text}|${lines.length}` : '';
  }
  function markPanelStale() {
    const k = panelKey(scrapeRenderedTranscriptDom());
    if (k) staleKey = k;
  }
  function freshPanelLines() {
    const lines = scrapeRenderedTranscriptDom();
    return lines.length && panelKey(lines) !== staleKey ? lines : [];
  }
  function watchPageVideoId() {
    const flexy = document.querySelector('ytd-watch-flexy');
    return flexy ? flexy.getAttribute('video-id') : null;
  }

  async function tryOpenAndScrapeNativeTranscript(vid) {
    // Give the watch page a moment to switch to this video before trusting anything it shows.
    for (let i = 0; i < 10 && vid && watchPageVideoId() && watchPageVideoId() !== vid; i++) await sleep(300);
    const existing = freshPanelLines();
    if (existing.length > 0) return existing;

    // YouTube may still be building the description when we get here, so give its "Show transcript" button
    // a few seconds to appear (and open the description once, because it likes to hide in there).
    let transcriptBtn = null;
    let expanded = false;
    for (let i = 0; i < 12 && !transcriptBtn; i++) {
      if (i) await sleep(300);
      const expandBtn = expanded ? null : document.querySelector('tp-yt-paper-button#expand, #description-inline-expander #expand');
      if (expandBtn && expandBtn.offsetParent !== null) {
        expandBtn.click();
        expanded = true;
        await sleep(350);
      }
      transcriptBtn =
        document.querySelector('ytd-video-description-transcript-section-renderer button') ||
        Array.from(document.querySelectorAll('button')).find((b) =>
          /show transcript|mostrar transcri|transcripción|transkript/i.test((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || ''))
        );
    }

    if (!transcriptBtn) return [];
    transcriptBtn.click();

    for (let i = 0; i < 16; i++) {
      await sleep(300);
      const scraped = freshPanelLines();
      if (scraped.length > 0) return scraped;
    }
    return [];
  }

  // Jumps the video to a time when you click a timestamp in the list.
  function seekYouTubePlayer(seconds) {
    // Shorts keeps several <video> elements around; the one that is playing is the one we want.
    const video = document.querySelector('#movie_player video.html5-main-video')
      || Array.from(document.querySelectorAll('video')).find((v) => !v.paused)
      || document.querySelector('video');
    if (video) {
      video.currentTime = Math.max(0, seconds);
      try {
        video.play().catch(() => {});
      } catch (_) {}
    }
  }

  // ---------- Formatters (TXT / Markdown / SRT) ----------
  // Glues lines into paragraphs: a long silence starts a new one, and so does a sentence end
  // once it is long enough. The break goes before the line that follows the pause.
  // Each paragraph remembers when it starts, so it can carry a timestamp like any other line.
  function groupIntoParagraphs(segments) {
    const paragraphs = [];
    let start = 0;
    let current = [];
    let currentLen = 0;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const prev = i > 0 ? segments[i - 1] : null;
      const gap = prev ? (seg.start - (prev.start + prev.dur)) : 0;

      if (gap > 3.5 && current.length) {
        paragraphs.push({ start, text: current.join(' ') });
        current = [];
        currentLen = 0;
      }

      if (!current.length) start = seg.start;
      current.push(seg.text);
      currentLen += seg.text.length + 1;

      const endsSentence = /[.!?…]["')\]]*$/.test(seg.text);
      if ((currentLen >= 340 && endsSentence) || currentLen >= 520) {
        paragraphs.push({ start, text: current.join(' ') });
        current = [];
        currentLen = 0;
      }
    }
    if (current.length) paragraphs.push({ start, text: current.join(' ') });
    return paragraphs;
  }

  // Plain text: captions or paragraphs, each with or without its time. The two options combine freely.
  function formatPlainText(segments, meta, includeTs, mergePara) {
    const rows = mergePara ? groupIntoParagraphs(segments) : segments;
    return rows
      .map((s) => (includeTs ? `[${formatTimestamp(s.start)}] ${s.text}` : s.text))
      .join(mergePara ? '\n\n' : '\n');
  }

  // Markdown with a small header. With timestamps, each one links to that moment on YouTube.
  // The labels stay in English on purpose so files look the same for everyone.
  function formatMarkdown(segments, meta, trackLabel, includeTs, mergePara) {
    const lines = [
      `# ${meta.title}`,
      '',
      meta.channel ? `- **Channel:** ${meta.channel}` : null,
      `- **URL:** ${meta.url}`,
      trackLabel ? `- **Language:** ${trackLabel}` : null,
      `- **Segments:** ${segments.length}`,
      '',
      '---',
      '',
    ].filter((l) => l !== null);

    for (const s of mergePara ? groupIntoParagraphs(segments) : segments) {
      const link = `https://youtu.be/${encodeURIComponent(meta.videoId)}?t=${Math.floor(s.start)}`;
      const time = includeTs ? `**[${formatTimestamp(s.start)}](${link})** ` : '';
      // Captions with times read best as a list; paragraphs need a blank line in between.
      // Without a bullet, single newlines would melt the whole transcript into one paragraph in Markdown viewers.
      lines.push(`${!mergePara ? '- ' : ''}${time}${s.text}`);
      if (mergePara) lines.push('');
    }
    if (!mergePara) lines.push('');
    return lines.join('\n');
  }

  // Standard subtitles. Each line ends where the next starts, so subtitles never overlap.
  // Cue end times that never run past the next cue's start (no overlaps), shared by SRT and VTT.
  function cueTimes(segments) {
    // In time order, with lines that start (almost) together folded into one cue: two cues cannot share a moment.
    const sorted = segments.map((s, i) => ({ s, i })).sort((x, y) => x.s.start - y.s.start || x.i - y.i).map((x) => x.s);
    const cues = [];
    for (const s of sorted) {
      const prev = cues[cues.length - 1];
      if (prev && s.start - prev.start < 0.04) {
        prev.text += '\n' + s.text;
        prev.dur = Math.max(prev.dur, s.dur);
      } else {
        cues.push({ start: s.start, dur: s.dur, text: s.text });
      }
    }
    return cues.map((c, i) => {
      const natural = c.start + Math.max(c.dur, 1);
      const end = i + 1 < cues.length ? Math.min(natural, cues[i + 1].start - 0.001) : natural;
      return { start: c.start, end, text: c.text };
    });
  }

  function formatSrt(segments) {
    return cueTimes(segments)
      .map((c, i) => `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}`)
      .join('\n\n') + '\n';
  }

  // WebVTT is SRT with a header and a dot instead of the comma. Browsers and HTML5 players read it natively.
  function formatVtt(segments) {
    return 'WEBVTT\n\n' + cueTimes(segments)
      .map((c, i) => `${i + 1}\n${formatSrtTime(c.start).replace(',', '.')} --> ${formatSrtTime(c.end).replace(',', '.')}\n${c.text}`)
      .join('\n\n') + '\n';
  }

  // Ready to paste into an AI chat: a small header (title, channel, URL), then the text itself.
  function formatForAi(segments, meta, includeTs, mergePara) {
    const head = [
      `${t('yt_aiTitle')}: ${meta.title}`,
      meta.channel ? `${t('yt_aiChannel')}: ${meta.channel}` : null,
      `URL: ${meta.url}`,
    ].filter(Boolean).join('\n');
    return `${head}\n\n${t('yt_aiTranscript')}:\n${formatPlainText(segments, meta, includeTs, mergePara)}\n`;
  }

  // "[Music]", "[Applause]", ♪ ... : sound cues that auto-captions sprinkle in. Lines left empty disappear.
  function stripSoundCues(list) {
    const out = [];
    for (const s of list) {
      const text = s.text.replace(/\[[^\]]{1,40}\]/g, '').replace(/[♪♫]+/g, '').replace(/\s+/g, ' ').trim();
      if (text) out.push({ ...s, text, searchText: normalizeSearch(text) });
    }
    return out;
  }

  // ---------- Scoped Styles ----------
  // All CSS lives here, prefixed yt-te- so it cannot touch YouTube's own styling (and vice versa).
  const STYLES = `
    /* Native YouTube action-bar & player-controls buttons */
    .yt-te-native-btn {
      appearance: none;
      border: none;
      border-radius: 18px;
      height: 36px;
      padding: 0 14px;
      margin-left: 8px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: "Roboto", "Arial", sans-serif;
      font-size: 14px;
      font-weight: 500;
      line-height: 36px;
      cursor: pointer;
      white-space: nowrap;
      vertical-align: middle;
      background: var(--yt-spec-badge-chip-background, rgba(255, 255, 255, 0.1));
      color: var(--yt-spec-text-primary, #f1f1f1);
      transition: background 0.15s ease;
    }
    .yt-te-native-btn:hover {
      background: var(--yt-spec-button-chip-background-hover, rgba(255, 255, 255, 0.2));
    }
    .yt-te-native-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #ef233c;
      flex-shrink: 0;
    }
    .yt-te-player-btn {
      display: inline-flex !important;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 100%;
      background: transparent;
      border: none;
      color: #ffffff;
      font-family: "Roboto", "Arial", sans-serif;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.02em;
      cursor: pointer;
      opacity: 0.9;
      padding: 0;
      vertical-align: top;
    }
    .yt-te-player-btn:hover { opacity: 1; }
    .yt-te-player-badge {
      border: 1.5px solid rgba(255, 255, 255, 0.9);
      border-radius: 4px;
      padding: 1px 4px;
      line-height: 1.15;
    }

    /* Export format hover help box (SaudaLabs standard) */
    .yt-te-help-bar {
      background: #f8f9fc;
      border-bottom: 1px solid #e6e8ee;
      padding: 7px 18px;
      font-size: 11.5px;
      line-height: 1.4;
      color: #4a5364;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .yt-te-help-title {
      font-weight: 700;
      color: #1f2532;
      font-size: 11.5px;
    }

    #yt-te-launcher {
      position: fixed;
      bottom: 22px;
      right: 22px;
      z-index: 99990;
      display: none;
      align-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #yt-te-launcher.yt-te-visible { display: flex; }
    #yt-te-launcher.yt-te-collapsed { right: 0; }
    .yt-te-group-label { font-size: 12.5px; align-self: center; margin-left: 8px; }
    .yt-te-kofi-card + .yt-te-show-btn { margin-top: 8px; }
    .yt-te-pill {
      display: inline-flex;
      align-items: center;
      background: linear-gradient(135deg, #d90429 0%, #ef233c 60%, #ff4d4d 100%);
      border-radius: 999px;
      box-shadow: 0 4px 16px rgba(217, 4, 41, 0.35), 0 1px 3px rgba(0, 0, 0, 0.25);
      overflow: hidden;
      transition: transform 0.15s ease, box-shadow 0.15s ease;
    }
    .yt-te-pill:hover {
      transform: translateY(-1px);
      box-shadow: 0 6px 20px rgba(217, 4, 41, 0.45), 0 2px 6px rgba(0, 0, 0, 0.28);
    }
    .yt-te-open-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: #ffffff;
      font-size: 13px;
      font-weight: 600;
      padding: 9px 12px 9px 14px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      white-space: nowrap;
      font-family: inherit;
    }
    .yt-te-hide-btn {
      appearance: none;
      border: none;
      border-left: 1px solid rgba(255, 255, 255, 0.28);
      background: transparent;
      color: rgba(255, 255, 255, 0.92);
      font-size: 14px;
      line-height: 1;
      padding: 9px 11px;
      cursor: pointer;
      font-family: inherit;
    }
    .yt-te-hide-btn:hover { background: rgba(0, 0, 0, 0.16); color: #fff; }
    .yt-te-tab-btn {
      appearance: none;
      border: none;
      background: linear-gradient(135deg, #d90429 0%, #ef233c 100%);
      color: #ffffff;
      font-size: 12px;
      font-weight: 700;
      padding: 9px 11px 9px 13px;
      border-radius: 999px 0 0 999px;
      cursor: pointer;
      box-shadow: 0 3px 12px rgba(217, 4, 41, 0.35);
      font-family: inherit;
    }
    .yt-te-tab-btn:hover { padding-right: 15px; }

    #yt-te-backdrop {
      position: fixed;
      inset: 0;
      z-index: 99999;
      background: rgba(12, 15, 22, 0.72); /* no blur: over a playing video it would be redone for every frame */
      display: none;
      align-items: center;
      justify-content: center;
      padding: 18px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #yt-te-backdrop.yt-te-open { display: flex; }

    #yt-te-modal {
      width: min(860px, 96vw);
      max-height: 90vh;
      background: #f8f9fb;
      color: #181c24;
      border-radius: 16px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.38);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      border: 1px solid rgba(0, 0, 0, 0.08);
    }

    .yt-te-header {
      background: #ffffff;
      padding: 14px 18px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    .yt-te-title-wrap { min-width: 0; flex: 1; }
    .yt-te-title {
      font-size: 15.5px;
      font-weight: 700;
      color: #12151c;
      margin: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .yt-te-subtitle {
      font-size: 12px;
      color: #5c6576;
      margin-top: 3px;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .yt-te-badge {
      display: inline-flex;
      align-items: center;
      background: #fff0f2;
      color: #c1121f;
      font-weight: 600;
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 999px;
    }
    .yt-te-close {
      appearance: none;
      border: 1px solid #e2e5ec;
      background: #ffffff;
      color: #495163;
      width: 30px;
      height: 30px;
      border-radius: 8px;
      font-size: 16px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .yt-te-close:hover { background: #f2f4f8; color: #111; }

    .yt-te-toolbar {
      background: #ffffff;
      padding: 10px 18px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .yt-te-search {
      flex: 1 1 200px;
      min-width: 160px;
      padding: 7px 11px;
      border: 1px solid #d5dae4;
      border-radius: 8px;
      font-size: 13px;
      background: #f9fafc;
      color: #181c24;
      outline: none;
      font-family: inherit;
    }
    .yt-te-search:focus {
      border-color: #d90429;
      background: #ffffff;
      box-shadow: 0 0 0 3px rgba(217, 4, 41, 0.12);
    }
    .yt-te-select {
      padding: 7px 9px;
      border: 1px solid #d5dae4;
      border-radius: 8px;
      font-size: 12.5px;
      background: #ffffff;
      color: #181c24;
      font-family: inherit;
      max-width: 210px;
    }
    .yt-te-check {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12.5px;
      color: #363e4d;
      cursor: pointer;
      user-select: none;
      padding: 4px 6px;
      border-radius: 6px;
    }
    .yt-te-check:hover { background: #f2f4f8; }

    .yt-te-actions-bar {
      background: #f3f5f9;
      padding: 8px 18px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .yt-te-stats {
      font-size: 12px;
      color: #566073;
      font-weight: 500;
    }
    .yt-te-btn-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .yt-te-btn {
      appearance: none;
      border: 1px solid #d5dae4;
      background: #ffffff;
      color: #1f2532;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 11px;
      border-radius: 8px;
      cursor: pointer;
      font-family: inherit;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .yt-te-btn:hover:not(:disabled) { background: #edf0f6; border-color: #bcc3d1; }
    .yt-te-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .yt-te-btn-primary {
      background: #d90429;
      border-color: #d90429;
      color: #ffffff;
    }
    .yt-te-btn-primary:hover:not(:disabled) {
      background: #b80322;
      border-color: #b80322;
    }

    .yt-te-body {
      flex: 1;
      overflow-y: auto;
      padding: 12px 18px;
      min-height: 90px;
    }
    .yt-te-status {
      text-align: center;
      padding: 36px 20px;
      color: #556074;
      font-size: 13.5px;
      line-height: 1.5;
    }
    .yt-te-status-actions {
      margin-top: 12px;
      display: flex;
      justify-content: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .yt-te-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .yt-te-row {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 7px 10px;
      background: #ffffff;
      border: 1px solid #eceff5;
      border-radius: 8px;
      font-size: 13.5px;
      line-height: 1.48;
      color: #1c222e;
    }
    .yt-te-row:hover { border-color: #d6dce8; background: #fcfdff; }
    .yt-te-ts {
      appearance: none;
      border: none;
      background: #eef2ff;
      color: #2c4ecf;
      font-size: 11.5px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      padding: 2px 7px;
      border-radius: 6px;
      cursor: pointer;
      flex-shrink: 0;
      margin-top: 1px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .yt-te-ts:hover { background: #dce5ff; }
    .yt-te-seg-text { flex: 1; word-break: break-word; }
    .yt-te-mark {
      background: #ffe066;
      color: #111;
      padding: 0 2px;
      border-radius: 3px;
    }

    /* Discreet Ko-fi support footer */
    .yt-te-footer {
      flex-shrink: 0;
      border-top: 1px solid #e6e8ee;
      background: #ffffff;
      padding: 10px 18px;
    }
    .yt-te-kofi-card {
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
    .yt-te-kofi-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: 12px;
      color: #4a5568;
      flex: 1 1 260px;
    }
    .yt-te-kofi-title { font-weight: 700; color: #1f2430; }
    .yt-te-kofi-actions { display: flex; align-items: center; gap: 8px; }
    .yt-te-kofi-link {
      text-decoration: none;
      background: #29abe0;
      color: #ffffff;
      font-weight: 600;
      font-size: 12px;
      padding: 6px 11px;
      border-radius: 8px;
      white-space: nowrap;
      transition: filter 0.12s ease;
    }
    .yt-te-kofi-link:hover { filter: brightness(0.94); }
    .yt-te-kofi-dismiss {
      appearance: none;
      border: none;
      background: transparent;
      color: #7b8498;
      font-size: 14px;
      cursor: pointer;
      padding: 4px 6px;
      border-radius: 6px;
    }
    .yt-te-kofi-dismiss:hover { background: rgba(0, 0, 0, 0.06); color: #222; }
    .yt-te-kit-note { display: block; font-size: 12px; margin-bottom: 6px; color: inherit; opacity: 0.8; }
    .yt-te-footer-mini {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 11.5px;
      color: #6b7486;
      flex-wrap: wrap;
    }
    .yt-te-footer-mini a {
      color: #1d8ec2;
      text-decoration: none;
      font-weight: 600;
    }
    .yt-te-footer-mini a:hover { text-decoration: underline; }
    .yt-te-btn:focus-visible, .yt-te-ts:focus-visible, .yt-te-close:focus-visible, .yt-te-check:focus-within,
    .yt-te-search:focus-visible, .yt-te-select:focus-visible { outline: 2px solid #3ea6ff; outline-offset: 2px; }

    /* Dark theme: follows YouTube's own <html dark> switch */
    html[dark] #yt-te-backdrop, html[dark] #yt-te-launcher { color-scheme: dark; }
    html[dark] #yt-te-modal { background: #181818; color: #f1f1f1; border-color: rgba(255,255,255,0.12); }
    html[dark] .yt-te-header, html[dark] .yt-te-toolbar, html[dark] .yt-te-footer { background: #212121; border-color: #3a3a3a; }
    html[dark] .yt-te-actions-bar, html[dark] .yt-te-help-bar { background: #1d1d1d; border-color: #3a3a3a; }
    html[dark] .yt-te-title { color: #f1f1f1; }
    html[dark] .yt-te-subtitle, html[dark] .yt-te-stats, html[dark] .yt-te-help-bar, html[dark] .yt-te-status { color: #aaaaaa; }
    html[dark] .yt-te-help-title { color: #f1f1f1; }
    html[dark] .yt-te-badge { background: #3b1218; color: #ff8a96; }
    html[dark] .yt-te-close, html[dark] .yt-te-btn, html[dark] .yt-te-select { background: #2a2a2a; border-color: #4a4a4a; color: #f1f1f1; }
    html[dark] .yt-te-close:hover, html[dark] .yt-te-btn:hover:not(:disabled) { background: #3a3a3a; }
    html[dark] .yt-te-btn-primary { background: #d90429; border-color: #d90429; color: #fff; }
    html[dark] .yt-te-search { background: #121212; border-color: #4a4a4a; color: #f1f1f1; }
    html[dark] .yt-te-search:focus { background: #0f0f0f; }
    html[dark] .yt-te-check { color: #d8d8d8; }
    html[dark] .yt-te-check:hover { background: #2a2a2a; }
    html[dark] .yt-te-row { background: #212121; border-color: #333; color: #f1f1f1; }
    html[dark] .yt-te-row:hover { background: #262626; border-color: #4a4a4a; }
    html[dark] .yt-te-ts { background: #25304f; color: #9db4ff; }
    html[dark] .yt-te-ts:hover { background: #31407a; }
    html[dark] .yt-te-kofi-card { background: #1b2a33; border-color: #2c4452; }
    html[dark] .yt-te-kofi-text, html[dark] .yt-te-kofi-title, html[dark] .yt-te-footer-mini { color: #cfd8dc; }
  `;

  // Adds the stylesheet once.
  function injectStyles() {
    if (document.getElementById('yt-te-styles')) return;
    const style = document.createElement('style');
    style.id = 'yt-te-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- App State ----------
  // Which video the address bar says we are on, and which one the shown transcript belongs to.
  let currentVideoId = null;
  let loadedVideoId = null;
  let videoMeta = { videoId: '', title: '', channel: '', url: '' };
  let tracks = [];
  let selectedTrackIndex = 0;
  let fromPanel = false; // true when the lines on screen came from YouTube's own panel, which picks its own language
  let segments = [];
  let searchQuery = '';
  let onlyMatches = false;
  let includeTimestamps = readPref(STORAGE_KEYS.includeTimestamps, true);
  let mergeParagraphs = readPref(STORAGE_KEYS.mergeParagraphs, false);
  let removeCues = readPref(STORAGE_KEYS.removeCues, false);
  let lastFocus = null; // who had focus before the window opened, so Esc can give it back
  let cueCache = { src: null, out: null };
  let btnHidden = readPref(STORAGE_KEYS.btnHidden, false); // shrunk to a small tab at the edge
  let btnOff = readPref(STORAGE_KEYS.btnOff, false); // no buttons on the page at all; the toolbar icon still works
  let kofiDismissed = readPref(STORAGE_KEYS.kofiDismissed, false);
  let isLoading = false;
  let errorMsg = '';
  let hoveredExportKind = null;
  let renderLimit = 120;
  let searchTimer = null;
  // Ticket number of the newest load. A load that wakes up holding an old ticket knows the page
  // moved on and quietly throws its results away.
  let loadSeq = 0;

  // DOM refs
  let launcher = null;
  let backdrop = null;
  let titleEl = null;
  let subtitleEl = null;
  let searchInput = null;
  let trackSelect = null;
  let tsCheckbox = null;
  let paraCheckbox = null;
  let cuesCheckbox = null;
  let filterCheckbox = null;
  let statsEl = null;
  let helpTitleEl = null;
  let helpBodyEl = null;
  let bodyArea = null;
  let footerArea = null;
  let copyBtn = null;
  let txtBtn = null;
  let mdBtn = null;
  let srtBtn = null;
  let vttBtn = null;
  let aiBtn = null;

  // Text for the explanation bar: it changes with whichever button the mouse is hovering.
  function getExportHelpInfo(kind) {
    const { list } = getActiveSegments();
    const count = list.length;
    const scope = searchQuery.trim() && onlyMatches
      ? t(count === 1 ? 'yt_scopeMatchOne' : 'yt_scopeMatchMany', count)
      : t(count === 1 ? 'yt_scopeAllOne' : 'yt_scopeAllMany', count);
    const styleNote = mergeParagraphs
      ? t(includeTimestamps ? 'yt_styleTsPara' : 'yt_stylePara')
      : t(includeTimestamps ? 'yt_styleTs' : 'yt_styleLines');

    if (kind === 'only') return { title: t('yt_onlyMatches'), body: t('yt_onlyMatchesTip') };
    if (kind === 'ts') return { title: t('yt_timestamps'), body: t('yt_timestampsTip') };
    if (kind === 'para') return { title: t('yt_paragraphs'), body: t('yt_paragraphsTip') };
    if (kind === 'cues') return { title: t('yt_removeCues'), body: t('yt_removeCuesTip') };
    if (kind === 'ai') return { title: t('yt_helpAiTitle', scope), body: t('yt_helpAiBody') };
    if (kind === 'vtt') return { title: t('yt_helpVttTitle', scope), body: t('yt_helpVttBody') };

    if (kind === 'copy') {
      return {
        title: t('yt_helpCopyTitle', scope),
        body: t('yt_helpCopyBody', scope, styleNote),
      };
    }
    if (kind === 'txt') {
      return {
        title: t('yt_helpTxtTitle', scope),
        body: t('yt_helpTxtBody', scope, styleNote),
      };
    }
    if (kind === 'md') {
      return {
        title: t('yt_helpMdTitle', scope),
        body: t('yt_helpMdBody', includeTimestamps ? t(mergeParagraphs ? 'yt_helpMdLinksPara' : 'yt_helpMdLinks') : styleNote),
      };
    }
    if (kind === 'srt') {
      return {
        title: t('yt_helpSrtTitle', scope),
        body: t('yt_helpSrtBody'),
      };
    }
    return {
      title: t('yt_helpReadyTitle', scope),
      body: t('yt_helpDefaultBody'),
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
    launcher.classList.toggle('yt-te-collapsed', btnHidden);

    if (btnHidden) {
      const tab = el('button', 'yt-te-tab-btn', 'CC');
      tab.type = 'button';
      tab.title = t('yt_openTitle');
      tab.onclick = () => {
        btnHidden = false;
        writePref(STORAGE_KEYS.btnHidden, false);
        renderLauncher();
        openModal();
      };
      launcher.appendChild(tab);
      return;
    }

    const pill = el('div', 'yt-te-pill');
    const openBtn = el('button', 'yt-te-open-btn', t('yt_transcript'));
    openBtn.type = 'button';
    openBtn.title = t('yt_openBtnTitle');
    openBtn.onclick = () => openModal();

    const hideBtn = el('button', 'yt-te-hide-btn', '›');
    hideBtn.type = 'button';
    hideBtn.title = t('yt_collapseTitle');
    hideBtn.setAttribute('aria-label', t('yt_collapseLabel'));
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
      const kit = el('a', 'yt-te-kit-note', t('yt_kitNote'));
      kit.href = KOFI_URL;
      kit.target = '_blank';
      kit.rel = 'noopener noreferrer';
      footerArea.appendChild(kit);
    }
    const toggle = el('label', 'yt-te-check yt-te-show-btn');
    toggle.title = t('yt_showButtonTitle');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = !btnOff;
    box.onchange = () => {
      btnOff = !box.checked;
      btnHidden = false;
      writePref(STORAGE_KEYS.btnOff, btnOff);
      writePref(STORAGE_KEYS.btnHidden, false);
      renderLauncher();
      syncRoute();
    };
    toggle.append(box, document.createTextNode(t('yt_showButton')), i18nApi.picker());

    if (!kofiDismissed) {
      const card = el('div', 'yt-te-kofi-card');
      const textBox = el('div', 'yt-te-kofi-text');
      textBox.appendChild(el('span', 'yt-te-kofi-title', t('yt_kofiTitle')));
      textBox.appendChild(
        el('span', '', t('yt_kofiText'))
      );

      const actions = el('div', 'yt-te-kofi-actions');
      const link = el('a', 'yt-te-kofi-link', t('yt_kofiSupport'));
      link.href = KOFI_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      const dismiss = el('button', 'yt-te-kofi-dismiss', '✕');
      dismiss.type = 'button';
      dismiss.title = t('yt_kofiDismiss');
      dismiss.setAttribute('aria-label', t('yt_kofiDismiss'));
      dismiss.onclick = () => {
        kofiDismissed = true;
        writePref(STORAGE_KEYS.kofiDismissed, true);
        renderFooter();
      };

      actions.append(link, dismiss);
      card.append(textBox, actions);
      footerArea.append(card, toggle);
    } else {
      const mini = el('div', 'yt-te-footer-mini');
      mini.appendChild(el('span', '', t('yt_localNote')));
      const supportLink = el('a', '', t('yt_kofiSupportMini'));
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.append(supportLink, toggle);
      footerArea.appendChild(mini);
    }
  }

  // Where a search matches inside the original text. Both sides are folded the same way as the filter
  // (lowercase, accents stripped), and each folded character remembers which original character it came from,
  // so "cafe" highlights "café" and odd characters cannot shift the cut points.
  function findMatchRanges(text, query) {
    const normQuery = normalizeSearch(query);
    if (!normQuery) return [];
    let norm = '';
    const origin = [];
    let i = 0;
    for (const ch of text) { // by code point, so emoji are never cut in half
      const folded = normalizeSearch(ch);
      for (let k = 0; k < folded.length; k++) origin.push(i);
      norm += folded;
      i += ch.length;
    }
    const ranges = [];
    let at = norm.indexOf(normQuery);
    while (at !== -1) {
      const from = origin[at];
      const last = origin[at + normQuery.length - 1];
      const lastChar = String.fromCodePoint(text.codePointAt(last));
      ranges.push([from, last + lastChar.length]);
      at = norm.indexOf(normQuery, at + normQuery.length);
    }
    return ranges;
  }

  // Wraps search matches in <mark>. Built from text nodes, so caption text can never become markup.
  function buildHighlightedNodes(text, query) {
    const frag = document.createDocumentFragment();
    const ranges = query ? findMatchRanges(text, query) : [];
    let idx = 0;
    for (const [from, to] of ranges) {
      if (from < idx) continue;
      if (from > idx) frag.appendChild(document.createTextNode(text.slice(idx, from)));
      frag.appendChild(el('mark', 'yt-te-mark', text.slice(from, to)));
      idx = to;
    }
    if (idx < text.length) frag.appendChild(document.createTextNode(text.slice(idx)));
    return frag;
  }

  // The lines to show and export: everything, or only the matches when "Only matches" is on.
  function getActiveSegments() {
    let base = segments;
    if (removeCues) {
      if (cueCache.src !== segments) cueCache = { src: segments, out: stripSoundCues(segments) };
      base = cueCache.out;
    }
    const normQ = normalizeSearch(searchQuery.trim());
    if (!normQ) return { list: base, matchCount: base.length, total: base.length };
    const matched = base.filter((s) => s.searchText.includes(normQ));
    return {
      list: onlyMatches ? matched : base,
      matchCount: matched.length,
      total: base.length,
    };
  }

  // Buttons are off while loading or when there is nothing to export.
  function updateExportButtonsState() {
    const { list } = getActiveSegments();
    const disabled = isLoading || list.length === 0;
    copyBtn.disabled = disabled;
    txtBtn.disabled = disabled;
    mdBtn.disabled = disabled;
    srtBtn.disabled = disabled;
    vttBtn.disabled = disabled;
    aiBtn.disabled = disabled;
    // This one only makes sense once something was typed in the search box.
    filterCheckbox.disabled = !searchQuery.trim();
    filterCheckbox.parentElement.style.opacity = filterCheckbox.disabled ? '0.55' : '1';
    updateExportHelpUI();
  }

  // Draws whichever state we are in: loading, error, empty or the list. Only the first batch of lines
  // is rendered; the exports always contain everything.
  function renderBody() {
    if (!bodyArea) return;
    bodyArea.replaceChildren();

    titleEl.textContent = videoMeta.title || t('yt_name');
    subtitleEl.replaceChildren();
    if (videoMeta.channel) {
      subtitleEl.appendChild(el('span', '', videoMeta.channel));
    }
    const badge = el('span', 'yt-te-badge', t('yt_badge'));
    subtitleEl.appendChild(badge);

    if (isLoading) {
      statsEl.textContent = t('yt_statsLoading');
      bodyArea.appendChild(el('div', 'yt-te-status', t('yt_loadingBody')));
      updateExportButtonsState();
      return;
    }

    if (errorMsg) {
      statsEl.textContent = t('yt_statsUnavailable');
      const box = el('div', 'yt-te-status');
      box.appendChild(el('div', '', errorMsg));
      const act = el('div', 'yt-te-status-actions');
      const retry = el('button', 'yt-te-btn yt-te-btn-primary', t('yt_retry'));
      retry.type = 'button';
      retry.onclick = () => loadCurrentVideoTranscript(true);
      const nativeBtn = el('button', 'yt-te-btn', t('yt_readPanel'));
      nativeBtn.type = 'button';
      nativeBtn.onclick = () => loadViaNativePanel();
      act.append(retry, nativeBtn);
      box.appendChild(act);
      bodyArea.appendChild(box);
      updateExportButtonsState();
      return;
    }

    if (!segments.length) {
      statsEl.textContent = t('yt_statsZero');
      bodyArea.appendChild(el('div', 'yt-te-status', t('yt_noLines')));
      updateExportButtonsState();
      return;
    }

    const q = searchQuery.trim();
    const { list, matchCount, total } = getActiveSegments();
    const wordCount = list.reduce((acc, s) => acc + s.text.split(/\s+/).filter(Boolean).length, 0);

    if (q) {
      statsEl.textContent = t(matchCount === 1 ? 'yt_statsMatchOne' : 'yt_statsMatchMany', matchCount, total, wordCount.toLocaleString(uiLang()));
    } else {
      statsEl.textContent = t('yt_statsLines', total, wordCount.toLocaleString(uiLang()));
    }

    if (list.length === 0) {
      bodyArea.appendChild(el('div', 'yt-te-status', t('yt_noMatch', q)));
      updateExportButtonsState();
      return;
    }

    const listEl = el('div', 'yt-te-list');
    const frag = document.createDocumentFragment();
    // What you see is what you export: paragraphs on screen too, when that option is on.
    const rows = mergeParagraphs ? groupIntoParagraphs(list) : list;
    const visible = rows.slice(0, renderLimit);
    for (const seg of visible) {
      const row = el('div', 'yt-te-row');
      if (includeTimestamps) {
        const tsBtn = el('button', 'yt-te-ts', formatTimestamp(seg.start));
        tsBtn.type = 'button';
        tsBtn.title = t('yt_jumpTo', formatTimestamp(seg.start));
        tsBtn.onclick = () => seekYouTubePlayer(seg.start);
        row.appendChild(tsBtn);
      }
      const txtSpan = el('span', 'yt-te-seg-text');
      txtSpan.appendChild(buildHighlightedNodes(seg.text, q));
      row.appendChild(txtSpan);
      frag.appendChild(row);
    }
    listEl.appendChild(frag);
    bodyArea.appendChild(listEl);

    if (rows.length > renderLimit) {
      const moreBox = el('div', 'yt-te-status');
      moreBox.style.padding = '12px';
      const moreBtn = el('button', 'yt-te-btn', t('yt_showMore', rows.length - renderLimit, rows.length));
      moreBtn.type = 'button';
      moreBtn.onclick = () => {
        renderLimit += 180;
        renderBody();
      };
      moreBox.appendChild(moreBtn);
      bodyArea.appendChild(moreBox);
    }
    updateExportButtonsState();
  }

  // Fills the language menu. Auto-generated tracks get an "(auto)" tag.
  function populateTrackSelector() {
    trackSelect.replaceChildren();
    if (!tracks.length) {
      const opt = el('option', '', t('yt_defaultTrack'));
      opt.value = '-1';
      trackSelect.appendChild(opt);
      trackSelect.disabled = true;
      return;
    }
    trackSelect.disabled = false;
    if (fromPanel) {
      const opt = el('option', '', t('yt_defaultTrack'));
      opt.value = '-1';
      opt.selected = true;
      trackSelect.appendChild(opt);
    }
    tracks.forEach((track, idx) => {
      const suffix = track.isAuto ? t('yt_autoSuffix') : '';
      const opt = el('option', '', `${track.label}${suffix}`);
      opt.value = String(idx);
      if (!fromPanel && idx === selectedTrackIndex) opt.selected = true;
      trackSelect.appendChild(opt);
    });
  }

  // Puts new lines on screen and keeps the language menu honest about where they came from.
  function showSegments(lines, panel) {
    segments = lines;
    fromPanel = panel;
    populateTrackSelector();
  }

  // Which track to open first: your language if a human captioned it, then the language spoken in the video
  // (the automatic track gives it away), then any human one. "First in the alphabet" is not a preference:
  // that is how everybody used to get Arabic.
  function preferredTrack() {
    const base = (code) => String(code || '').toLowerCase().split('-')[0];
    const human = (code) => tracks.findIndex((track) => !track.isAuto && base(track.languageCode) === base(code));
    const auto = tracks.find((track) => track.isAuto);
    const picks = [human(navigator.language), auto ? human(auto.languageCode) : -1, tracks.findIndex((track) => !track.isAuto)];
    return picks.find((idx) => idx >= 0) ?? 0;
  }

  // True when a newer load started or the video changed while we were waiting on the network.
  function isStaleLoad(my, vid) {
    const stale = my !== loadSeq || getVideoId() !== vid;
    // Left the video with nobody else taking over: do not leave "Loading" stuck for the next visit.
    if (stale && my === loadSeq) isLoading = false;
    return stale;
  }

  // Loads the language picked in the menu, with the native panel as a backup.
  async function selectAndLoadTrack(index) {
    if (!tracks[index]) return;
    const my = ++loadSeq;
    const vid = getVideoId();
    selectedTrackIndex = index;
    isLoading = true;
    errorMsg = '';
    renderBody();
    const fetched = await fetchTrackSegments(tracks[index].baseUrl);
    if (isStaleLoad(my, vid)) return;
    if (fetched.length > 0) {
      showSegments(fetched, false);
      isLoading = false;
      renderBody();
      return;
    }
    // Fallback to native panel if timedtext returned empty
    const scraped = await tryOpenAndScrapeNativeTranscript(vid);
    if (isStaleLoad(my, vid)) return;
    isLoading = false;
    if (scraped.length > 0) {
      showSegments(scraped, true);
    } else {
      segments = [];
      errorMsg = t('yt_errBlocked');
    }
    renderBody();
  }

  // The "Read from YouTube Panel" button: skip the downloads and scrape what the page shows.
  async function loadViaNativePanel() {
    const my = ++loadSeq;
    const vid = getVideoId();
    isLoading = true;
    errorMsg = '';
    renderBody();
    const scraped = await tryOpenAndScrapeNativeTranscript(vid);
    if (isStaleLoad(my, vid)) return;
    isLoading = false;
    if (scraped.length > 0) {
      showSegments(scraped, true);
      loadedVideoId = currentVideoId;
    } else {
      errorMsg = t('yt_errNoPanel');
    }
    renderBody();
  }

  // The main load: try each source for the track list in order of freshness, fetch the preferred track
  // (a manual one if there is one), and fall back to the native panel. After every wait it checks
  // whether it is still the current load.
  async function loadCurrentVideoTranscript(forceReload = false) {
    const vid = getVideoId();
    if (!vid) return;
    if (!forceReload && loadedVideoId === vid && (segments.length > 0 || isLoading)) {
      if (!trackSelect.options.length) populateTrackSelector(); // the window was just rebuilt in another language
      renderBody(); // already there, or already on its way: a second click must not start a second load
      return;
    }

    const my = ++loadSeq;
    loadedVideoId = vid;
    renderLimit = 120;
    videoMeta = getMetaFromDom(vid);
    tracks = [];
    segments = [];
    fromPanel = false;
    errorMsg = '';
    isLoading = true;
    populateTrackSelector();
    renderBody();

    let info = getLivePlayerInfo(vid);
    if (!info) info = await fetchWatchPagePlayerInfo(vid);
    if (isStaleLoad(my, vid)) return;
    if (!info) info = await fetchInnertubePlayerInfo(vid);
    if (isStaleLoad(my, vid)) return;

    if (info) {
      if (info.title) videoMeta.title = info.title;
      if (info.channel) videoMeta.channel = info.channel;
      tracks = info.tracks || [];
    }
    if (!info || !info.title) {
      // The page headline may still show the previous video right after navigation; oEmbed cannot.
      const oe = await fetchOembedMeta(vid);
      if (isStaleLoad(my, vid)) return;
      if (oe) {
        videoMeta.title = oe.title;
        if (oe.channel) videoMeta.channel = oe.channel;
      }
    }

    if (tracks.length > 0) {
      selectedTrackIndex = preferredTrack();
      populateTrackSelector();
      const fetched = await fetchTrackSegments(tracks[selectedTrackIndex].baseUrl);
      if (isStaleLoad(my, vid)) return;
      if (fetched.length > 0) {
        showSegments(fetched, false);
        isLoading = false;
        renderBody();
        return;
      }
    } else {
      populateTrackSelector();
    }

    // Final fallback: YouTube's built-in transcript panel DOM
    const scraped = await tryOpenAndScrapeNativeTranscript(vid);
    if (isStaleLoad(my, vid)) return;
    isLoading = false;
    if (scraped.length > 0) {
      showSegments(scraped, true);
    } else {
      errorMsg = t('yt_errNoCaptions');
    }
    renderBody();
  }

  // Remembers each button's real label while it is showing a temporary one, so two quick clicks
  // cannot leave it stuck on "Copied!" forever.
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
    }, 1500);
    flashState.set(btn, { orig, timer });
  }

  // Builds the main window once; after that it is only hidden and shown.
  function buildModal() {
    if (backdrop) return;
    backdrop = el('div');
    backdrop.id = 'yt-te-backdrop';
    backdrop.onclick = (e) => {
      if (e.target === backdrop) closeModal();
    };

    const modal = el('div');
    modal.id = 'yt-te-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', t('yt_name'));
    modal.setAttribute('tabindex', '-1');

    // Header
    const header = el('div', 'yt-te-header');
    const titleWrap = el('div', 'yt-te-title-wrap');
    titleEl = el('h2', 'yt-te-title', t('yt_name'));
    subtitleEl = el('div', 'yt-te-subtitle');
    titleWrap.append(titleEl, subtitleEl);

    const closeBtn = el('button', 'yt-te-close', '✕');
    closeBtn.type = 'button';
    closeBtn.title = t('yt_close');
    closeBtn.setAttribute('aria-label', t('yt_close'));
    closeBtn.onclick = () => closeModal();
    header.append(titleWrap, closeBtn);

    // Toolbar
    const toolbar = el('div', 'yt-te-toolbar');
    searchInput = el('input', 'yt-te-search');
    searchInput.type = 'search';
    searchInput.placeholder = t('yt_searchPlaceholder');
    searchInput.setAttribute('aria-label', t('yt_searchPlaceholder'));
    searchInput.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = searchInput.value;
        renderLimit = 120;
        renderBody();
      }, 120);
    };

    trackSelect = el('select', 'yt-te-select');
    trackSelect.title = t('yt_trackTitle');
    trackSelect.setAttribute('aria-label', t('yt_trackTitle'));
    trackSelect.onchange = () => {
      const idx = Number(trackSelect.value);
      if (!Number.isNaN(idx) && idx >= 0) selectAndLoadTrack(idx);
    };

    const filterLabel = el('label', 'yt-te-check');
    filterCheckbox = document.createElement('input');
    filterCheckbox.type = 'checkbox';
    filterCheckbox.checked = onlyMatches;
    filterCheckbox.onchange = () => {
      onlyMatches = filterCheckbox.checked;
      renderBody();
    };
    filterLabel.append(filterCheckbox, document.createTextNode(t('yt_onlyMatches')));

    const tsLabel = el('label', 'yt-te-check');
    tsCheckbox = document.createElement('input');
    tsCheckbox.type = 'checkbox';
    tsCheckbox.checked = includeTimestamps;
    tsCheckbox.onchange = () => {
      includeTimestamps = tsCheckbox.checked;
      writePref(STORAGE_KEYS.includeTimestamps, includeTimestamps);
      renderBody();
    };
    tsLabel.append(tsCheckbox, document.createTextNode(t('yt_timestamps')));

    const paraLabel = el('label', 'yt-te-check');
    paraCheckbox = document.createElement('input');
    paraCheckbox.type = 'checkbox';
    paraCheckbox.checked = mergeParagraphs;
    paraCheckbox.onchange = () => {
      mergeParagraphs = paraCheckbox.checked;
      writePref(STORAGE_KEYS.mergeParagraphs, mergeParagraphs);
      renderBody();
    };
    paraLabel.append(paraCheckbox, document.createTextNode(t('yt_paragraphs')));

    const cuesLabel = el('label', 'yt-te-check');
    cuesCheckbox = document.createElement('input');
    cuesCheckbox.type = 'checkbox';
    cuesCheckbox.checked = removeCues;
    cuesCheckbox.onchange = () => {
      removeCues = cuesCheckbox.checked;
      writePref(STORAGE_KEYS.removeCues, removeCues);
      renderBody();
    };
    cuesLabel.append(cuesCheckbox, document.createTextNode(t('yt_removeCues')));

    toolbar.append(searchInput, trackSelect, filterLabel, tsLabel, paraLabel, cuesLabel);

    // Actions bar
    const actionsBar = el('div', 'yt-te-actions-bar');
    statsEl = el('div', 'yt-te-stats', t('yt_ready'));
    statsEl.setAttribute('role', 'status');
    statsEl.setAttribute('aria-live', 'polite');

    const btnGroup = el('div', 'yt-te-btn-group');
    copyBtn = el('button', 'yt-te-btn yt-te-btn-primary', t('yt_copyClean'));
    copyBtn.type = 'button';
    copyBtn.onclick = async () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const text = formatPlainText(list, videoMeta, includeTimestamps, mergeParagraphs);
      const ok = await copyToClipboard(text);
      flashButton(copyBtn, ok ? t('yt_copied') : t('yt_copyFailed'));
    };

    txtBtn = el('button', 'yt-te-btn', 'TXT');
    txtBtn.type = 'button';
    txtBtn.onclick = () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const contentStr = formatPlainText(list, videoMeta, includeTimestamps, mergeParagraphs);
      downloadBlob(`${safeFilename(videoMeta.title)}.txt`, contentStr, 'text/plain;charset=utf-8');
      flashButton(txtBtn, t('yt_savedTxt'));
    };

    mdBtn = el('button', 'yt-te-btn', 'Markdown');
    mdBtn.type = 'button';
    mdBtn.onclick = () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const trackLabel = !fromPanel && tracks[selectedTrackIndex] ? tracks[selectedTrackIndex].label : '';
      const contentStr = formatMarkdown(list, videoMeta, trackLabel, includeTimestamps, mergeParagraphs);
      downloadBlob(`${safeFilename(videoMeta.title)}.md`, contentStr, 'text/markdown;charset=utf-8');
      flashButton(mdBtn, t('yt_savedMd'));
    };

    srtBtn = el('button', 'yt-te-btn', 'SRT');
    srtBtn.type = 'button';
    srtBtn.onclick = () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const contentStr = formatSrt(list);
      downloadBlob(`${safeFilename(videoMeta.title)}.srt`, contentStr, 'application/x-subrip;charset=utf-8');
      flashButton(srtBtn, t('yt_savedSrt'));
    };

    vttBtn = el('button', 'yt-te-btn', 'VTT');
    vttBtn.type = 'button';
    vttBtn.onclick = () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      downloadBlob(`${safeFilename(videoMeta.title)}.vtt`, formatVtt(list), 'text/vtt;charset=utf-8');
      flashButton(vttBtn, t('yt_savedVtt'));
    };

    aiBtn = el('button', 'yt-te-btn', t('yt_copyAi'));
    aiBtn.type = 'button';
    aiBtn.onclick = async () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const ok = await copyToClipboard(formatForAi(list, videoMeta, includeTimestamps, mergeParagraphs));
      flashButton(aiBtn, ok ? t('yt_copied') : t('yt_copyFailed'));
    };

    const bindHelp = (btn, kind) => {
      const show = () => {
        hoveredExportKind = kind;
        // The whole label explains itself on hover, and so does the bar below.
        btn.title = getExportHelpInfo(kind).body;
        updateExportHelpUI();
      };
      btn.onmouseenter = show;
      btn.onfocus = show;
    };
    bindHelp(copyBtn, 'copy');
    bindHelp(txtBtn, 'txt');
    bindHelp(mdBtn, 'md');
    bindHelp(srtBtn, 'srt');
    bindHelp(vttBtn, 'vtt');
    bindHelp(aiBtn, 'ai');
    bindHelp(cuesLabel, 'cues');
    bindHelp(filterLabel, 'only');
    bindHelp(tsLabel, 'ts');
    bindHelp(paraLabel, 'para');

    btnGroup.onmouseleave = toolbar.onmouseleave = () => {
      hoveredExportKind = null;
      updateExportHelpUI();
    };
    btnGroup.append(el('strong', 'yt-te-group-label', t('yt_groupCopy')), copyBtn, aiBtn, el('strong', 'yt-te-group-label', t('yt_groupDownload')), txtBtn, mdBtn, srtBtn, vttBtn);
    actionsBar.append(statsEl, btnGroup);

    // Hover export explanation bar
    const helpBar = el('div', 'yt-te-help-bar');
    helpTitleEl = el('div', 'yt-te-help-title', '');
    helpBodyEl = el('div', '', '');
    helpBar.append(helpTitleEl, helpBodyEl);

    // Body & Footer
    bodyArea = el('div', 'yt-te-body');
    footerArea = el('div', 'yt-te-footer');

    modal.append(header, toolbar, actionsBar, helpBar, bodyArea, footerArea);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    // Keyboard isolation: YouTube listens for single-key shortcuts (space, k, f, m, c, arrows...) on the whole page.
    // While our window is open, keys stay inside it, so typing in the search box or choosing in the language menu
    // never toggles the video behind it. This runs while the event bubbles out of the window, after the focused
    // control has already received the key, so typing and the menu keep working.
    backdrop.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
        return;
      }
      if (e.key === 'Tab') {
        const items = Array.from(modal.querySelectorAll('button, a[href], input, select, [tabindex]:not([tabindex="-1"])'))
          .filter((n) => !n.disabled && n.offsetParent !== null);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        const active = backdrop.getRootNode().activeElement;
        if (e.shiftKey && (active === first || !modal.contains(active))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (active === last || !modal.contains(active))) { e.preventDefault(); first.focus(); }
      }
    });
    // keyup and keypress are filtered by YouTube too (for example space on keyup)
    ['keyup', 'keypress'].forEach((type) => backdrop.addEventListener(type, (e) => e.stopPropagation()));

    renderFooter();
  }

  // Shows the window and starts loading this video's transcript.
  function openModal() {
    buildModal();
    if (!backdrop.classList.contains('yt-te-open')) lastFocus = document.activeElement;
    backdrop.classList.add('yt-te-open');
    loadCurrentVideoTranscript(false);
    setTimeout(() => {
      if (searchInput) searchInput.focus();
    }, 60);
  }

  // Hides the window. Nothing is destroyed, the data stays.
  function closeModal() {
    if (!backdrop || !backdrop.classList.contains('yt-te-open')) return;
    backdrop.classList.remove('yt-te-open');
    if (lastFocus && typeof lastFocus.focus === 'function' && document.contains(lastFocus)) {
      try { lastFocus.focus(); } catch (_) {}
    }
    lastFocus = null;
  }

  // Puts a Transcript button next to Like / Share and a small badge in the player controls.
  // YouTube rebuilds those bars whenever it feels like it, so this runs repeatedly and
  // re-attaches what went missing.
  function mountNativeButtons() {
    if (btnOff) {
      ['yt-te-actionbar-btn', 'yt-te-player-btn'].forEach((id) => document.getElementById(id)?.remove());
      return false;
    }
    const vid = getVideoId();
    const isWatchPage = location.pathname === '/watch' || location.pathname.startsWith('/live/');

    // 1) Action bar button below video (next to Like / Share / Download)
    let actionBarMounted = false;
    if (vid && isWatchPage) {
      const container =
        document.querySelector('ytd-watch-metadata #actions #top-level-buttons-computed') ||
        document.querySelector('ytd-watch-metadata #menu #top-level-buttons-computed') ||
        document.querySelector('#actions-inner #top-level-buttons-computed') ||
        document.querySelector('ytd-watch-metadata #flexible-item-buttons') ||
        document.querySelector('ytd-watch-metadata #actions-inner');
      if (container) {
        let btn = document.getElementById('yt-te-actionbar-btn');
        if (!btn) {
          btn = el('button', 'yt-te-native-btn');
          btn.id = 'yt-te-actionbar-btn';
          btn.type = 'button';
          btn.title = t('yt_actionBtnTitle');
          btn.append(el('span', 'yt-te-native-dot'), el('span', '', t('yt_transcript')));
          btn.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            openModal();
          };
          container.appendChild(btn);
        } else if (btn.parentElement !== container) {
          container.appendChild(btn);
        }
        actionBarMounted = true;
      }
    } else {
      const oldActionBtn = document.getElementById('yt-te-actionbar-btn');
      if (oldActionBtn) oldActionBtn.remove();
    }

    // 2) Subtle CC+ button inside video player right controls (next to Autoplay / CC / Settings)
    let playerMounted = false;
    if (vid && isWatchPage) {
      const rightControls = document.querySelector('#movie_player .ytp-right-controls');
      if (rightControls) {
        let pbtn = document.getElementById('yt-te-player-btn');
        if (!pbtn) {
          pbtn = el('button', 'ytp-button yt-te-player-btn');
          pbtn.id = 'yt-te-player-btn';
          pbtn.type = 'button';
          pbtn.title = t('yt_openTitle');
          pbtn.setAttribute('aria-label', t('yt_openTitle'));
          pbtn.appendChild(el('span', 'yt-te-player-badge', 'TXT'));
          pbtn.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            openModal();
          };
          rightControls.insertBefore(pbtn, rightControls.firstChild);
        }
        playerMounted = true;
      }
    } else {
      const oldPlayerBtn = document.getElementById('yt-te-player-btn');
      if (oldPlayerBtn) oldPlayerBtn.remove();
    }

    // The in-player badge is easy to miss, so only the action-bar button counts as "mounted" for hiding the floating pill.
    return actionBarMounted;
  }

  // YouTube is a single-page app and never really reloads, so this runs on a timer and after
  // navigation to notice a new video and keep the buttons in place.
  let navStartSeen = false;
  // Sites sometimes rebuild the whole page and sweep our pieces away with it. Put back what is missing.
  function stayOnPage() {
    injectStyles();
    for (const node of [launcher, backdrop]) if (node && !node.isConnected) document.body.appendChild(node);
  }

  function syncRoute() {
    if (document.hidden) return; // nobody is looking, so nobody is missing a button
    stayOnPage();
    const vid = getVideoId();
    const changed = vid !== currentVideoId;
    currentVideoId = vid;
    if (changed && !navStartSeen) markPanelStale();
    if (changed) navStartSeen = false;
    const nativeMounted = mountNativeButtons();
    if (launcher) {
      // Show floating pill ONLY as fallback (e.g. Shorts or mobile) when native watch buttons are absent
      launcher.classList.toggle('yt-te-visible', Boolean(vid) && !nativeMounted && !btnOff);
    }
    if (changed && backdrop && backdrop.classList.contains('yt-te-open')) {
      if (vid) loadCurrentVideoTranscript(true);
      else closeModal();
    }
  }

  // Answers the toolbar icon: open the window, or explain that a video is needed first.
  function registerToolbarListener() {
    const api = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);
    if (!api || !api.runtime || !api.runtime.onMessage) return;
    // Answers through sendResponse (works in Firefox and Chromium alike); nothing asynchronous, so no `return true`.
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SAUDALABS_YT_OPEN') return false;
      if (!getVideoId()) {
        sendResponse({ opened: false, reason: t('yt_openFirst') });
        return false;
      }
      openModal();
      sendResponse({ opened: true });
      return false;
    });
  }

  // Another language was chosen: take our pieces down and build them again in it.
  function changeLanguage() {
    if (!launcher) return;
    const wasOpen = backdrop && backdrop.classList.contains('yt-te-open');
    if (backdrop) backdrop.remove();
    backdrop = null;
    ['yt-te-actionbar-btn', 'yt-te-player-btn'].forEach((id) => document.getElementById(id)?.remove());
    renderLauncher();
    syncRoute();
    if (wasOpen) openModal();
  }

  // Start-up: styles, floating button, toolbar listener, then keep an eye on the route.
  function init() {
    injectStyles();
    launcher = el('div');
    launcher.id = 'yt-te-launcher';
    document.body.appendChild(launcher);
    renderLauncher();
    registerToolbarListener();
    syncRoute();
    i18nApi.onChange(changeLanguage);

    window.addEventListener('yt-navigate-start', () => { navStartSeen = true; markPanelStale(); });
    window.addEventListener('yt-navigate-finish', () => setTimeout(syncRoute, 250));
    window.addEventListener('popstate', () => setTimeout(syncRoute, 250));
    setInterval(syncRoute, 1600);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
  // You read the whole file. That deserves a coffee, and the Ko-fi link above is right there.

})();
