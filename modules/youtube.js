(() => {
  'use strict';

  if (window.__YT_TRANSCRIPT_EXPORTER_LOADED__) return;
  window.__YT_TRANSCRIPT_EXPORTER_LOADED__ = true;

  const KOFI_URL = 'https://ko-fi.com/saudalabs';

  const STORAGE_KEYS = {
    btnHidden: 'yt_te_btn_hidden',
    kofiDismissed: 'yt_te_kofi_dismissed',
    includeTimestamps: 'yt_te_include_ts',
    mergeParagraphs: 'yt_te_merge_para',
  };

  // In Firefox content scripts, content.fetch runs with the page's origin and cookies
  const pageFetch = (typeof content !== 'undefined' && content.fetch)
    ? content.fetch.bind(content)
    : (url, opts = {}) => fetch(url, { credentials: 'include', ...opts });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  function normalizeSearch(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  function decodeHtmlEntities(str) {
    if (!str) return '';
    try {
      const doc = new DOMParser().parseFromString(String(str), 'text/html');
      return (doc.body && doc.body.textContent) ? doc.body.textContent : String(str);
    } catch (_) {
      return String(str);
    }
  }

  function cleanText(str) {
    return decodeHtmlEntities(str)
      .replace(/\u200b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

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

  function formatTimestamp(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatSrtTime(seconds) {
    const msTotal = Math.max(0, Math.round((seconds || 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    const ms = msTotal % 1000;
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
  }

  function parseTimestampToSeconds(str) {
    const parts = String(str || '').trim().split(':').map((p) => Number(p));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 1) return parts[0];
    return 0;
  }

  function safeFilename(str) {
    const cleaned = String(str || 'youtube-transcript')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return cleaned || 'youtube-transcript';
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

  // ---------- Robust JSON extraction helper ----------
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
      title: title || `YouTube Video (${videoId})`,
      channel,
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
    };
  }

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
          const t = list[i];
          if (!t || !t.baseUrl) continue;
          const nameObj = t.name || {};
          const label =
            nameObj.simpleText ||
            (nameObj.runs && nameObj.runs[0] && nameObj.runs[0].text) ||
            t.languageCode ||
            'Unknown';
          tracks.push({
            baseUrl: String(t.baseUrl),
            languageCode: String(t.languageCode || ''),
            label: String(label),
            isAuto: t.kind === 'asr',
            vssId: String(t.vssId || ''),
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

  function getYtOrigin() {
    return (location && location.hostname && location.hostname.endsWith('youtube.com'))
      ? location.origin
      : 'https://www.youtube.com';
  }

  async function fetchWatchPagePlayerInfo(videoId) {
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
    return null;
  }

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

    if (!apiKey) {
      try {
        for (const sc of document.scripts) {
          const t = sc.textContent || '';
          const mKey = t.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
          if (mKey) {
            apiKey = mKey[1];
            const mVer = t.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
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

  async function tryOpenAndScrapeNativeTranscript() {
    const existing = scrapeRenderedTranscriptDom();
    if (existing.length > 0) return existing;

    // Try expanding description if "Show transcript" button is hidden inside it
    const expandBtn = document.querySelector('tp-yt-paper-button#expand, #description-inline-expander #expand');
    if (expandBtn && expandBtn.offsetParent !== null) {
      expandBtn.click();
      await sleep(350);
    }

    const transcriptBtn =
      document.querySelector('ytd-video-description-transcript-section-renderer button') ||
      Array.from(document.querySelectorAll('button')).find((b) =>
        /show transcript|mostrar transcri|transcripción|transkript/i.test((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || ''))
      );

    if (!transcriptBtn) return [];
    transcriptBtn.click();

    for (let i = 0; i < 16; i++) {
      await sleep(300);
      const scraped = scrapeRenderedTranscriptDom();
      if (scraped.length > 0) return scraped;
    }
    return [];
  }

  function seekYouTubePlayer(seconds) {
    const video = document.querySelector('video.html5-main-video, video');
    if (video) {
      video.currentTime = Math.max(0, seconds);
      try {
        video.play().catch(() => {});
      } catch (_) {}
    }
  }

  // ---------- Formatters (TXT / Markdown / SRT) ----------
  function groupIntoParagraphs(segments) {
    if (!segments.length) return '';
    const paragraphs = [];
    let current = [];
    let currentLen = 0;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const prev = i > 0 ? segments[i - 1] : null;
      const gap = prev ? (seg.start - (prev.start + prev.dur)) : 0;

      current.push(seg.text);
      currentLen += seg.text.length + 1;

      const endsSentence = /[.!?…]["')\]]*$/.test(seg.text);
      if ((currentLen >= 340 && endsSentence) || currentLen >= 520 || gap > 3.5) {
        paragraphs.push(current.join(' '));
        current = [];
        currentLen = 0;
      }
    }
    if (current.length) paragraphs.push(current.join(' '));
    return paragraphs.join('\n\n');
  }

  function formatPlainText(segments, meta, includeTs, mergePara) {
    if (includeTs) {
      return segments.map((s) => `[${formatTimestamp(s.start)}] ${s.text}`).join('\n');
    }
    if (mergePara) {
      return groupIntoParagraphs(segments);
    }
    return segments.map((s) => s.text).join('\n');
  }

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

    if (includeTs) {
      for (const s of segments) {
        const sec = Math.floor(s.start);
        const link = `https://youtu.be/${encodeURIComponent(meta.videoId)}?t=${sec}`;
        lines.push(`- **[${formatTimestamp(s.start)}](${link})** ${s.text}`);
      }
    } else if (mergePara) {
      lines.push(groupIntoParagraphs(segments));
    } else {
      for (const s of segments) {
        lines.push(s.text);
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  function formatSrt(segments) {
    const blocks = [];
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const nextStart = i + 1 < segments.length ? segments[i + 1].start : s.start + s.dur;
      const end = Math.max(s.start + 0.5, Math.min(s.start + Math.max(s.dur, 1), nextStart));
      blocks.push(
        `${i + 1}\n${formatSrtTime(s.start)} --> ${formatSrtTime(end)}\n${s.text}`
      );
    }
    return blocks.join('\n\n') + '\n';
  }

  // ---------- Scoped Styles ----------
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
      background: rgba(12, 15, 22, 0.62);
      backdrop-filter: blur(3px);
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
      min-height: 220px;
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
  `;

  function injectStyles() {
    if (document.getElementById('yt-te-styles')) return;
    const style = document.createElement('style');
    style.id = 'yt-te-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- App State ----------
  let currentVideoId = null;
  let loadedVideoId = null;
  let videoMeta = { videoId: '', title: '', channel: '', url: '' };
  let tracks = [];
  let selectedTrackIndex = 0;
  let segments = [];
  let searchQuery = '';
  let onlyMatches = false;
  let includeTimestamps = readPref(STORAGE_KEYS.includeTimestamps, true);
  let mergeParagraphs = readPref(STORAGE_KEYS.mergeParagraphs, false);
  let btnHidden = readPref(STORAGE_KEYS.btnHidden, false);
  let kofiDismissed = readPref(STORAGE_KEYS.kofiDismissed, false);
  let isLoading = false;
  let errorMsg = '';
  let hoveredExportKind = null;
  let renderLimit = 120;
  let searchTimer = null;

  // DOM refs
  let launcher = null;
  let backdrop = null;
  let titleEl = null;
  let subtitleEl = null;
  let searchInput = null;
  let trackSelect = null;
  let tsCheckbox = null;
  let paraCheckbox = null;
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

  function getExportHelpInfo(kind) {
    const { list } = getActiveSegments();
    const count = list.length;
    const scope = searchQuery.trim() && onlyMatches
      ? `${count} matching line${count === 1 ? '' : 's'}`
      : `all ${count} line${count === 1 ? '' : 's'}`;
    const styleNote = includeTimestamps
      ? 'with [MM:SS] timestamps'
      : (mergeParagraphs ? 'grouped into clean paragraphs (no timestamps)' : 'one line per caption (no timestamps)');

    if (kind === 'copy') {
      return {
        title: `Copy Clean to Clipboard — ${scope}`,
        body: `Copies ${scope} ${styleNote} straight to your clipboard so you can paste into Docs, Notion, or AI chats — no file downloaded.`,
      };
    }
    if (kind === 'txt') {
      return {
        title: `Plain Text (.txt) — ${scope}`,
        body: `Downloads a lightweight .txt file with ${scope} ${styleNote}. Opens in Notepad, Word, or any text editor.`,
      };
    }
    if (kind === 'md') {
      return {
        title: `Markdown (.md) — ${scope}`,
        body: `Best for Obsidian, Notion, or study notes. Includes video title, channel, link, and ${includeTimestamps ? 'clickable YouTube timestamp links [MM:SS] for every line' : styleNote}.`,
      };
    }
    if (kind === 'srt') {
      return {
        title: `Subtitles (.srt) — ${scope}`,
        body: `Standard subtitle file with exact start --> end timecodes (00:00:00,000). Ready for video editors (Premiere, DaVinci, CapCut, VLC).`,
      };
    }
    return {
      title: `Ready to export ${scope}`,
      body: 'Hover over any export button above to see what file format it creates and what text/timestamps are included.',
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
    launcher.classList.toggle('yt-te-collapsed', btnHidden);

    if (btnHidden) {
      const tab = el('button', 'yt-te-tab-btn', 'CC');
      tab.type = 'button';
      tab.title = 'Open YouTube Transcript Exporter';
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
    const openBtn = el('button', 'yt-te-open-btn', 'Transcript');
    openBtn.type = 'button';
    openBtn.title = 'Search, copy & export this video transcript';
    openBtn.onclick = () => openModal();

    const hideBtn = el('button', 'yt-te-hide-btn', '×');
    hideBtn.type = 'button';
    hideBtn.title = 'Collapse button to side edge';
    hideBtn.setAttribute('aria-label', 'Collapse button');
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
      const card = el('div', 'yt-te-kofi-card');
      const textBox = el('div', 'yt-te-kofi-text');
      textBox.appendChild(el('span', 'yt-te-kofi-title', '☕ 100% free, open & private — built by an indie maker (SaudaLabs)'));
      textBox.appendChild(
        el('span', '', 'Saved you time, or want a feature / custom tweak? Say hi or support development on Ko-fi.')
      );

      const actions = el('div', 'yt-te-kofi-actions');
      const link = el('a', 'yt-te-kofi-link', '☕ Support or Request on Ko-fi ↗');
      link.href = KOFI_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      const dismiss = el('button', 'yt-te-kofi-dismiss', '✕');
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
      const mini = el('div', 'yt-te-footer-mini');
      mini.appendChild(el('span', '', '100% local in your browser · Zero data collected'));
      const supportLink = el('a', '', '☕ Support or request features on Ko-fi ↗');
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.appendChild(supportLink);
      footerArea.appendChild(mini);
    }
  }

  function buildHighlightedNodes(text, query) {
    const frag = document.createDocumentFragment();
    if (!query) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }
    const normQuery = normalizeSearch(query);
    if (!normQuery) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }
    const lowerText = text.toLowerCase();
    const lowerQuery = query.toLowerCase();
    let idx = 0;
    let found = lowerText.indexOf(lowerQuery, idx);
    if (found === -1) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }
    while (found !== -1) {
      if (found > idx) {
        frag.appendChild(document.createTextNode(text.slice(idx, found)));
      }
      const mark = el('mark', 'yt-te-mark', text.slice(found, found + lowerQuery.length));
      frag.appendChild(mark);
      idx = found + lowerQuery.length;
      found = lowerText.indexOf(lowerQuery, idx);
    }
    if (idx < text.length) {
      frag.appendChild(document.createTextNode(text.slice(idx)));
    }
    return frag;
  }

  function getActiveSegments() {
    const normQ = normalizeSearch(searchQuery.trim());
    if (!normQ) return { list: segments, matchCount: segments.length };
    const matched = segments.filter((s) => s.searchText.includes(normQ));
    return {
      list: onlyMatches ? matched : segments,
      matchCount: matched.length,
    };
  }

  function updateExportButtonsState() {
    const { list } = getActiveSegments();
    const disabled = isLoading || list.length === 0;
    copyBtn.disabled = disabled;
    txtBtn.disabled = disabled;
    mdBtn.disabled = disabled;
    srtBtn.disabled = disabled;
    paraCheckbox.disabled = includeTimestamps;
    paraCheckbox.parentElement.style.opacity = includeTimestamps ? '0.45' : '1';
    updateExportHelpUI();
  }

  function renderBody() {
    if (!bodyArea) return;
    bodyArea.replaceChildren();

    titleEl.textContent = videoMeta.title || 'YouTube Transcript Exporter';
    subtitleEl.replaceChildren();
    if (videoMeta.channel) {
      subtitleEl.appendChild(el('span', '', videoMeta.channel));
    }
    const badge = el('span', 'yt-te-badge', '100% Local · No Tracking');
    subtitleEl.appendChild(badge);

    if (isLoading) {
      statsEl.textContent = 'Loading transcript...';
      bodyArea.appendChild(el('div', 'yt-te-status', 'Fetching transcript tracks locally from YouTube...'));
      updateExportButtonsState();
      return;
    }

    if (errorMsg) {
      statsEl.textContent = 'Transcript unavailable';
      const box = el('div', 'yt-te-status');
      box.appendChild(el('div', '', errorMsg));
      const act = el('div', 'yt-te-status-actions');
      const retry = el('button', 'yt-te-btn yt-te-btn-primary', 'Retry');
      retry.type = 'button';
      retry.onclick = () => loadCurrentVideoTranscript(true);
      const nativeBtn = el('button', 'yt-te-btn', 'Read from YouTube Panel');
      nativeBtn.type = 'button';
      nativeBtn.onclick = () => loadViaNativePanel();
      act.append(retry, nativeBtn);
      box.appendChild(act);
      bodyArea.appendChild(box);
      updateExportButtonsState();
      return;
    }

    if (!segments.length) {
      statsEl.textContent = '0 segments';
      bodyArea.appendChild(el('div', 'yt-te-status', 'No transcript lines found for this video.'));
      updateExportButtonsState();
      return;
    }

    const q = searchQuery.trim();
    const { list, matchCount } = getActiveSegments();
    const wordCount = list.reduce((acc, s) => acc + s.text.split(/\s+/).filter(Boolean).length, 0);

    if (q) {
      statsEl.textContent = `${matchCount} matching line${matchCount === 1 ? '' : 's'} of ${segments.length} · ${wordCount.toLocaleString('en-US')} words`;
    } else {
      statsEl.textContent = `${segments.length} lines · ${wordCount.toLocaleString('en-US')} words`;
    }

    if (list.length === 0) {
      bodyArea.appendChild(el('div', 'yt-te-status', `No lines matched "${q}".`));
      updateExportButtonsState();
      return;
    }

    const listEl = el('div', 'yt-te-list');
    const frag = document.createDocumentFragment();
    const visible = list.slice(0, renderLimit);
    for (const seg of visible) {
      const row = el('div', 'yt-te-row');
      if (includeTimestamps) {
        const tsBtn = el('button', 'yt-te-ts', formatTimestamp(seg.start));
        tsBtn.type = 'button';
        tsBtn.title = `Jump video to ${formatTimestamp(seg.start)}`;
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

    if (list.length > renderLimit) {
      const moreBox = el('div', 'yt-te-status');
      moreBox.style.padding = '12px';
      const moreBtn = el('button', 'yt-te-btn', `Show more lines (${list.length - renderLimit} remaining — exports always include all ${list.length})`);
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

  function populateTrackSelector() {
    trackSelect.replaceChildren();
    if (!tracks.length) {
      const opt = el('option', '', 'Default track');
      opt.value = '-1';
      trackSelect.appendChild(opt);
      trackSelect.disabled = true;
      return;
    }
    trackSelect.disabled = false;
    tracks.forEach((t, idx) => {
      const suffix = t.isAuto ? ' (auto)' : '';
      const opt = el('option', '', `${t.label}${suffix}`);
      opt.value = String(idx);
      if (idx === selectedTrackIndex) opt.selected = true;
      trackSelect.appendChild(opt);
    });
  }

  async function selectAndLoadTrack(index) {
    if (!tracks[index]) return;
    selectedTrackIndex = index;
    isLoading = true;
    errorMsg = '';
    renderBody();
    const fetched = await fetchTrackSegments(tracks[index].baseUrl);
    if (fetched.length > 0) {
      segments = fetched;
      isLoading = false;
      renderBody();
      return;
    }
    // Fallback to native panel if timedtext returned empty
    const scraped = await tryOpenAndScrapeNativeTranscript();
    isLoading = false;
    if (scraped.length > 0) {
      segments = scraped;
    } else {
      segments = [];
      errorMsg = 'YouTube blocked direct caption download for this track. Click "Read from YouTube Panel" to capture it directly from the page.';
    }
    renderBody();
  }

  async function loadViaNativePanel() {
    isLoading = true;
    errorMsg = '';
    renderBody();
    const scraped = await tryOpenAndScrapeNativeTranscript();
    isLoading = false;
    if (scraped.length > 0) {
      segments = scraped;
      loadedVideoId = currentVideoId;
    } else {
      errorMsg = 'Could not find a transcript panel on this video. Make sure this video has captions/transcript enabled on YouTube.';
    }
    renderBody();
  }

  async function loadCurrentVideoTranscript(forceReload = false) {
    const vid = getVideoId();
    if (!vid) return;
    if (!forceReload && loadedVideoId === vid && segments.length > 0) {
      renderBody();
      return;
    }

    loadedVideoId = vid;
    renderLimit = 120;
    videoMeta = getMetaFromDom(vid);
    tracks = [];
    segments = [];
    errorMsg = '';
    isLoading = true;
    populateTrackSelector();
    renderBody();

    let info = getLivePlayerInfo(vid);
    if (!info) info = await fetchWatchPagePlayerInfo(vid);
    if (!info) info = await fetchInnertubePlayerInfo(vid);

    if (info) {
      if (info.title) videoMeta.title = info.title;
      if (info.channel) videoMeta.channel = info.channel;
      tracks = info.tracks || [];
    }

    if (tracks.length > 0) {
      // Prefer manual tracks over auto-generated when available
      const manualIdx = tracks.findIndex((t) => !t.isAuto);
      selectedTrackIndex = manualIdx >= 0 ? manualIdx : 0;
      populateTrackSelector();
      const fetched = await fetchTrackSegments(tracks[selectedTrackIndex].baseUrl);
      if (fetched.length > 0) {
        segments = fetched;
        isLoading = false;
        renderBody();
        return;
      }
    } else {
      populateTrackSelector();
    }

    // Final fallback: YouTube's built-in transcript panel DOM
    const scraped = await tryOpenAndScrapeNativeTranscript();
    isLoading = false;
    if (scraped.length > 0) {
      segments = scraped;
    } else {
      errorMsg = 'No captions or transcript were found for this video. If the video has captions, click "Read from YouTube Panel" or "Retry".';
    }
    renderBody();
  }

  function flashButton(btn, label) {
    const orig = btn.textContent;
    btn.textContent = label;
    setTimeout(() => {
      btn.textContent = orig;
    }, 1500);
  }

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
    modal.setAttribute('aria-label', 'YouTube Transcript Exporter');

    // Header
    const header = el('div', 'yt-te-header');
    const titleWrap = el('div', 'yt-te-title-wrap');
    titleEl = el('h2', 'yt-te-title', 'YouTube Transcript Exporter');
    subtitleEl = el('div', 'yt-te-subtitle');
    titleWrap.append(titleEl, subtitleEl);

    const closeBtn = el('button', 'yt-te-close', '✕');
    closeBtn.type = 'button';
    closeBtn.title = 'Close (Esc)';
    closeBtn.onclick = () => closeModal();
    header.append(titleWrap, closeBtn);

    // Toolbar
    const toolbar = el('div', 'yt-te-toolbar');
    searchInput = el('input', 'yt-te-search');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search keywords in transcript...';
    searchInput.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = searchInput.value;
        renderLimit = 120;
        renderBody();
      }, 120);
    };

    trackSelect = el('select', 'yt-te-select');
    trackSelect.title = 'Caption language track';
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
    filterLabel.append(filterCheckbox, document.createTextNode('Only matches'));

    const tsLabel = el('label', 'yt-te-check');
    tsCheckbox = document.createElement('input');
    tsCheckbox.type = 'checkbox';
    tsCheckbox.checked = includeTimestamps;
    tsCheckbox.onchange = () => {
      includeTimestamps = tsCheckbox.checked;
      writePref(STORAGE_KEYS.includeTimestamps, includeTimestamps);
      renderBody();
    };
    tsLabel.append(tsCheckbox, document.createTextNode('Timestamps'));

    const paraLabel = el('label', 'yt-te-check');
    paraCheckbox = document.createElement('input');
    paraCheckbox.type = 'checkbox';
    paraCheckbox.checked = mergeParagraphs;
    paraCheckbox.onchange = () => {
      mergeParagraphs = paraCheckbox.checked;
      writePref(STORAGE_KEYS.mergeParagraphs, mergeParagraphs);
      renderBody();
    };
    paraLabel.append(paraCheckbox, document.createTextNode('Paragraphs'));

    toolbar.append(searchInput, trackSelect, filterLabel, tsLabel, paraLabel);

    // Actions bar
    const actionsBar = el('div', 'yt-te-actions-bar');
    statsEl = el('div', 'yt-te-stats', 'Ready');

    const btnGroup = el('div', 'yt-te-btn-group');
    copyBtn = el('button', 'yt-te-btn yt-te-btn-primary', 'Copy Clean');
    copyBtn.type = 'button';
    copyBtn.onclick = async () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const text = formatPlainText(list, videoMeta, includeTimestamps, mergeParagraphs);
      const ok = await copyToClipboard(text);
      flashButton(copyBtn, ok ? 'Copied!' : 'Copy failed');
    };

    txtBtn = el('button', 'yt-te-btn', 'Download TXT');
    txtBtn.type = 'button';
    txtBtn.onclick = () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const contentStr = formatPlainText(list, videoMeta, includeTimestamps, mergeParagraphs);
      downloadBlob(`${safeFilename(videoMeta.title)}.txt`, contentStr, 'text/plain;charset=utf-8');
      flashButton(txtBtn, 'Saved TXT');
    };

    mdBtn = el('button', 'yt-te-btn', 'Download MD');
    mdBtn.type = 'button';
    mdBtn.onclick = () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const trackLabel = tracks[selectedTrackIndex] ? tracks[selectedTrackIndex].label : '';
      const contentStr = formatMarkdown(list, videoMeta, trackLabel, includeTimestamps, mergeParagraphs);
      downloadBlob(`${safeFilename(videoMeta.title)}.md`, contentStr, 'text/markdown;charset=utf-8');
      flashButton(mdBtn, 'Saved MD');
    };

    srtBtn = el('button', 'yt-te-btn', 'Download SRT');
    srtBtn.type = 'button';
    srtBtn.onclick = () => {
      const { list } = getActiveSegments();
      if (!list.length) return;
      const contentStr = formatSrt(list);
      downloadBlob(`${safeFilename(videoMeta.title)}.srt`, contentStr, 'application/x-subrip;charset=utf-8');
      flashButton(srtBtn, 'Saved SRT');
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
    bindHelp(copyBtn, 'copy');
    bindHelp(txtBtn, 'txt');
    bindHelp(mdBtn, 'md');
    bindHelp(srtBtn, 'srt');

    btnGroup.onmouseleave = () => {
      hoveredExportKind = null;
      updateExportHelpUI();
    };
    btnGroup.append(copyBtn, txtBtn, mdBtn, srtBtn);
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

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && backdrop.classList.contains('yt-te-open')) {
        closeModal();
      }
    });

    renderFooter();
  }

  function openModal() {
    buildModal();
    backdrop.classList.add('yt-te-open');
    loadCurrentVideoTranscript(false);
    setTimeout(() => {
      if (searchInput) searchInput.focus();
    }, 60);
  }

  function closeModal() {
    if (backdrop) backdrop.classList.remove('yt-te-open');
  }

  function mountNativeButtons() {
    const vid = getVideoId();
    const isWatchPage = location.pathname === '/watch' || location.pathname.startsWith('/live/');

    // 1) Action bar button below video (next to Like / Share / Download)
    let actionBarMounted = false;
    if (vid && isWatchPage) {
      const container =
        document.querySelector('ytd-watch-metadata #actions #top-level-buttons-computed') ||
        document.querySelector('ytd-watch-metadata #menu #top-level-buttons-computed') ||
        document.querySelector('#actions-inner #top-level-buttons-computed');
      if (container) {
        let btn = document.getElementById('yt-te-actionbar-btn');
        if (!btn) {
          btn = el('button', 'yt-te-native-btn');
          btn.id = 'yt-te-actionbar-btn';
          btn.type = 'button';
          btn.title = 'Search, copy & download video transcript (TXT / MD / SRT)';
          btn.append(el('span', 'yt-te-native-dot'), el('span', '', 'Transcript'));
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
          pbtn.title = 'Open YouTube Transcript Exporter';
          pbtn.setAttribute('aria-label', 'Open YouTube Transcript Exporter');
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

    return actionBarMounted || playerMounted;
  }

  function syncRoute() {
    const vid = getVideoId();
    const changed = vid !== currentVideoId;
    currentVideoId = vid;
    const nativeMounted = mountNativeButtons();
    if (launcher) {
      // Show floating pill ONLY as fallback (e.g. Shorts or mobile) when native watch buttons are absent
      launcher.classList.toggle('yt-te-visible', Boolean(vid) && !nativeMounted);
    }
    if (changed && backdrop && backdrop.classList.contains('yt-te-open')) {
      if (vid) loadCurrentVideoTranscript(true);
      else closeModal();
    }
  }

  function registerToolbarListener() {
    const api = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);
    if (!api || !api.runtime || !api.runtime.onMessage) return;
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SAUDALABS_YT_OPEN') return undefined;
      const vid = getVideoId();
      if (!vid) {
        sendResponse({
          opened: false,
          reason: 'Open any YouTube video (/watch or /shorts) first, then click this icon or the "Transcript" button below the video.',
        });
        return false;
      }
      openModal();
      sendResponse({ opened: true });
      return false;
    });
  }

  function init() {
    injectStyles();
    launcher = el('div');
    launcher.id = 'yt-te-launcher';
    document.body.appendChild(launcher);
    renderLauncher();
    registerToolbarListener();
    syncRoute();

    window.addEventListener('yt-navigate-finish', () => setTimeout(syncRoute, 250));
    window.addEventListener('popstate', () => setTimeout(syncRoute, 250));
    setInterval(syncRoute, 1600);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
