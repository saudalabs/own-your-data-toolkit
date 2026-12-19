// AI Chat Exporter: the content script that lives inside ChatGPT, Claude, Gemini, Grok and Perplexity.
// It reads the open conversation (from the site's own session API when possible, from the DOM when not),
// shows a small export dialog, and saves files locally. Nothing ever leaves your browser.
(() => {
  'use strict';

  // The script can be injected twice (SPA navigation, reloads). Two of us on one page would be rude.
  if (window.__AI_CHAT_EXPORTER_LOADED__) return;
  window.__AI_CHAT_EXPORTER_LOADED__ = true;

  const KOFI_URL = 'https://ko-fi.com/saudalabs';

  // Preference names kept in the page's localStorage (so they survive a reload, not a reinstall).
  const STORAGE_KEYS = {
    btnHidden: 'ai_ce_btn_hidden',
    kofiDismissed: 'ai_ce_kofi_dismissed',
    yamlFrontmatter: 'ai_ce_yaml_fm',
    includeThinking: 'ai_ce_include_thinking',
  };

  // Firefox quirk: a content script's plain fetch carries the extension's origin; content.fetch borrows the page's.
  const pageFetch = (typeof content !== 'undefined' && content.fetch)
    ? content.fetch.bind(content)
    : (url, opts = {}) => fetch(url, { credentials: 'include', ...opts });

  // Translation helper: looks the text up in _locales, falling back to the key itself.
  // Everything the user can read goes through t(), so the same code speaks English and Brazilian Portuguese.
  const i18nApi = typeof browser !== 'undefined' ? browser : (typeof chrome !== 'undefined' ? chrome : null);

  function t(key, ...values) {
    try {
      const msg = i18nApi && i18nApi.i18n.getMessage(key, values.map(String));
      if (msg) return msg;
    } catch (_) {}
    return key;
  }

  // Browser UI language, used for dates and number grouping.
  function uiLocale() {
    try {
      return i18nApi.i18n.getUILanguage() || 'en-US';
    } catch (_) {
      return 'en-US';
    }
  }

  // Politeness between requests: we ask the server nicely, not 500 times a second.
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // localStorage can throw (private mode, blocked storage), so every access is wrapped. Prefs are stored as '1' / '0'.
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

  // Lowercase and strip accents so searching 'acai' finds 'açaí'.
  function normalizeSearch(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  // Removes characters Windows refuses in file names and caps the length. Nobody needs a 300-character title.
  function safeFilename(str) {
    const cleaned = String(str || 'ai-conversation')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return cleaned || 'ai-conversation';
  }

  // Minimal escaping for the printable HTML export.
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Accepts seconds, milliseconds or ISO strings (the APIs cannot agree) and returns a short local date.
  function formatShortDate(val) {
    if (!val) return '';
    const d = typeof val === 'number'
      ? new Date(val > 1e12 ? val : val * 1000)
      : new Date(val);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric', year: 'numeric' });
  }

  // Modern clipboard API first; the old hidden-textarea trick as a fallback for stricter pages.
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

  // Saves text as a file via a temporary link. The URL is released a moment later, once the download has started.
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

  // Tiny DOM builder. textContent only, never innerHTML, so chat text can't inject markup.
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // ---------- Platform Detection ----------
  // Works out which site we are on. Colors are the badge colors; supportsBatchApi says whether we can list chats via API.
  function detectPlatform() {
    const host = location.hostname.toLowerCase();
    if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) {
      return { id: 'chatgpt', name: 'ChatGPT', color: '#10a37f', supportsBatchApi: true };
    }
    if (host.includes('claude.ai')) {
      return { id: 'claude', name: 'Claude', color: '#c96442', supportsBatchApi: true };
    }
    if (host.includes('gemini.google.com')) {
      return { id: 'gemini', name: 'Gemini', color: '#1a73e8', supportsBatchApi: false };
    }
    if (host.includes('grok.com') || (host.includes('x.com') && location.pathname.startsWith('/i/grok'))) {
      return { id: 'grok', name: 'Grok', color: '#111827', supportsBatchApi: false };
    }
    if (host.includes('perplexity.ai')) {
      return { id: 'perplexity', name: 'Perplexity', color: '#0d9488', supportsBatchApi: false };
    }
    return { id: 'unknown', name: 'AI Chat', color: '#4f46e5', supportsBatchApi: false };
  }

  // ---------- Same-Origin Local Session APIs (ChatGPT & Claude) ----------
  // The same-origin session APIs: we ask the site for the data it already shows you, using your own login.
  let chatgptAccessToken = null;
  let claudeOrgId = null;

  // ChatGPT wants a bearer token; the session endpoint hands one out (cached until a 401 says otherwise).
  async function getChatGptToken() {
    if (chatgptAccessToken) return chatgptAccessToken;
    try {
      const res = await pageFetch(`${location.origin}/api/auth/session`, { credentials: 'include' });
      if (!res.ok) return null;
      const j = await res.json();
      if (j && j.accessToken) {
        chatgptAccessToken = j.accessToken;
        return chatgptAccessToken;
      }
    } catch (_) {}
    return null;
  }

  function getChatGptCurrentId() {
    // Matches /c/<uuid> AND /g/g-p-.../c/<uuid>
    const m = location.pathname.match(/\/c\/([a-zA-Z0-9-]{8,})/);
    return m ? m[1] : null;
  }

  // ChatGPT stores a conversation as a tree of nodes. We follow the active branch from the last node back to the root, then flip it.
  function parseChatGptMapping(data, withThinking = false) {
    const mapping = data && data.mapping;
    if (!mapping || typeof mapping !== 'object') return [];

    // Walk active branch from current_node back to root
    const chain = [];
    const visited = new Set();
    let cur = data.current_node;
    while (cur && mapping[cur] && !visited.has(cur)) {
      visited.add(cur);
      chain.push(mapping[cur]);
      cur = mapping[cur].parent;
    }
    chain.reverse();

    const nodes = chain.length > 0 ? chain : Object.values(mapping);
    const messages = [];

    for (const node of nodes) {
      const msg = node && node.message;
      if (!msg || !msg.author) continue;
      const role = msg.author.role;
      if (role !== 'user' && role !== 'assistant') continue;
      if (msg.metadata && msg.metadata.is_visually_hidden_from_conversation) continue;

      const content = msg.content || {};
      const ctype = content.content_type || '';
      let text = '';

      if (ctype === 'thoughts' && Array.isArray(content.thoughts)) {
        if (!withThinking) continue;
        const thoughtTxt = content.thoughts
          .map((th) => [th.summary, th.content].filter(Boolean).join('\n'))
          .filter(Boolean)
          .join('\n\n')
          .trim();
        if (!thoughtTxt) continue;
        text = `<details><summary>Thinking</summary>\n\n${thoughtTxt}\n\n</details>`;
      } else if (ctype === 'reasoning_recap') {
        if (!withThinking || !content.content) continue;
        text = `<details><summary>Thinking</summary>\n\n${String(content.content).trim()}\n\n</details>`;
      } else if (Array.isArray(content.parts)) {
        text = content.parts
          .map((p) => {
            if (typeof p === 'string') return p;
            if (p && typeof p === 'object' && typeof p.text === 'string') return p.text;
            return '';
          })
          .filter(Boolean)
          .join('\n\n')
          .trim();
      } else if (typeof content.text === 'string') {
        text = content.text.trim();
      }
      if (!text) continue;

      // Merge consecutive assistant messages if tool calls or thoughts split a single reply
      if (messages.length && messages[messages.length - 1].role === 'assistant' && role === 'assistant') {
        messages[messages.length - 1].markdown += '\n\n' + text;
        messages[messages.length - 1].plain += '\n\n' + text;
      } else {
        messages.push({ role, markdown: text, plain: text });
      }
    }
    return messages;
  }

  // Fetches one ChatGPT conversation. Throws on HTTP errors so callers can retry or report them.
  async function fetchChatGptConversation(convId, withThinking = false) {
    const token = await getChatGptToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await pageFetch(`${location.origin}/backend-api/conversation/${encodeURIComponent(convId)}`, {
      credentials: 'include',
      headers,
    });
    if (!res.ok) throw httpError(res.status);
    const data = await res.json();
    const messages = parseChatGptMapping(data, withThinking);
    return {
      id: convId,
      title: (data && data.title) || 'ChatGPT Conversation',
      url: `${location.origin}/c/${convId}`,
      messages,
    };
  }

  // Collects chats from three places: the plain history, the Projects sidebar, and links visible on screen as a safety net.
  async function listChatGptConversations(offset = 0, limit = 50) {
    const token = await getChatGptToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const items = [];
    const seen = new Set();

    // 1. Standard conversations endpoint
    try {
      const res = await pageFetch(
        `${location.origin}/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`,
        { credentials: 'include', headers }
      );
      if (res.ok) {
        const data = await res.json();
        const list = (data && data.items) || [];
        for (const it of list) {
          if (!it || !it.id || seen.has(it.id)) continue;
          seen.add(it.id);
          items.push({
            id: it.id,
            title: it.title || t('ai_untitled_chat'),
            updated: formatShortDate(it.update_time || it.create_time),
            project: it.gizmo_id ? `Project (${String(it.gizmo_id).slice(-6)})` : 'General',
            url: `${location.origin}/c/${it.id}`,
          });
        }
      }
    } catch (_) {}

    // 2. ChatGPT Projects (snorlax gizmos) — loads conversations inside project folders!
    if (offset === 0) {
      try {
        const pres = await pageFetch(
          `${location.origin}/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=50&owned_only=true`,
          { credentials: 'include', headers }
        );
        if (pres.ok) {
          const pdata = await pres.json();
          const pitems = (pdata && pdata.items) || [];
          for (const entry of pitems) {
            const gName =
              (entry && entry.gizmo && entry.gizmo.gizmo && entry.gizmo.gizmo.display && entry.gizmo.gizmo.display.name) ||
              (entry && entry.gizmo && entry.gizmo.display && entry.gizmo.display.name) ||
              'Project';
            const convs = (entry && entry.conversations && entry.conversations.items) || [];
            for (const c of convs) {
              if (!c || !c.id) continue;
              if (seen.has(c.id)) {
                const ex = items.find((x) => x.id === c.id);
                if (ex) ex.project = gName;
                continue;
              }
              seen.add(c.id);
              items.push({
                id: c.id,
                title: c.title || t('ai_untitled_project_chat'),
                updated: formatShortDate(c.update_time || c.create_time),
                project: gName,
                url: `${location.origin}/c/${c.id}`,
              });
            }
          }
        }
      } catch (_) {}

      // 3. Visible sidebar / current Project chat links as extra safety net
      document.querySelectorAll('nav a[href*="/c/"], aside a[href*="/c/"]').forEach((a) => {
        const href = a.getAttribute('href') || '';
        const m = href.match(/\/c\/([a-zA-Z0-9-]{8,})/);
        if (!m || seen.has(m[1])) return;
        seen.add(m[1]);
        const title = (a.textContent || '').trim() || t('ai_untitled_project_chat');
        const projMatch = href.match(/\/g\/g-p-[a-f0-9]+-([^/]+)\/c\//i);
        const projName = projMatch ? decodeURIComponent(projMatch[1]).replace(/-/g, ' ') : 'Sidebar';
        items.unshift({
          id: m[1],
          title,
          updated: t('ai_sidebar'),
          project: projName,
          url: href.startsWith('http') ? href : `${location.origin}${href}`,
        });
      });
    }

    return items;
  }

  // Claude scopes every request by organization, so we look up the first one once and remember it.
  async function getClaudeOrgId() {
    if (claudeOrgId) return claudeOrgId;
    try {
      const res = await pageFetch('https://claude.ai/api/organizations', { credentials: 'include' });
      if (!res.ok) return null;
      const orgs = await res.json();
      if (Array.isArray(orgs) && orgs.length > 0 && orgs[0].uuid) {
        claudeOrgId = orgs[0].uuid;
        return claudeOrgId;
      }
    } catch (_) {}
    return null;
  }

  // An Error that carries the HTTP status, so retry logic can tell 'try again later' from 'give up'.
  function httpError(status) {
    const err = new Error(`HTTP ${status}`);
    err.status = status;
    return err;
  }

  // Keeps only the active branch of a Claude conversation tree.
  // The Claude endpoint returns every branch; walk the active one back from the current leaf (edited or retried turns would otherwise show up twice).
  function selectClaudeBranch(data) {
    const raw = data && Array.isArray(data.chat_messages) ? data.chat_messages.filter(Boolean) : [];
    const leaf = data && data.current_leaf_message_uuid;
    if (!leaf) return raw;
    const byId = new Map();
    for (const m of raw) {
      if (m.uuid) byId.set(m.uuid, m);
    }
    const chain = [];
    const visited = new Set();
    let cur = byId.get(leaf);
    while (cur && !visited.has(cur.uuid)) {
      visited.add(cur.uuid);
      chain.push(cur);
      cur = byId.get(cur.parent_message_uuid);
    }
    return chain.length ? chain.reverse() : raw;
  }

  function getClaudeCurrentId() {
    const m = location.pathname.match(/\/chat\/([a-zA-Z0-9-]{8,})/);
    return m ? m[1] : null;
  }

  // Fetches one Claude conversation and flattens it into {role, markdown, plain} messages.
  async function fetchClaudeConversation(convId, withThinking = false) {
    const orgId = await getClaudeOrgId();
    if (!orgId) throw httpError(0);
    const res = await pageFetch(
      `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(convId)}?tree=True&rendering_mode=messages`,
      { credentials: 'include' }
    );
    if (!res.ok) throw httpError(res.status);
    const data = await res.json();
    const rawMsgs = selectClaudeBranch(data);
    const messages = [];

    for (const m of rawMsgs) {
      if (!m) continue;
      const role = m.sender === 'human' ? 'user' : 'assistant';
      const mdParts = [];
      const plainParts = [];
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (!b) continue;
          if (b.type === 'thinking' && withThinking && b.thinking) {
            const th = String(b.thinking).trim();
            if (th) {
              mdParts.push(`<details><summary>Thinking</summary>\n\n${th}\n\n</details>`);
              plainParts.push(`[THINKING]\n${th}\n[/THINKING]`);
            }
          } else if (b.type === 'text' && b.text) {
            const tx = String(b.text).trim();
            if (tx) {
              mdParts.push(tx);
              plainParts.push(tx);
            }
          }
        }
      }
      if (!mdParts.length && typeof m.text === 'string' && m.text.trim()) {
        mdParts.push(m.text.trim());
        plainParts.push(m.text.trim());
      }
      if (!mdParts.length) continue;
      messages.push({ role, markdown: mdParts.join('\n\n'), plain: plainParts.join('\n\n') });
    }

    return {
      id: convId,
      title: (data && data.name) || 'Claude Conversation',
      url: `https://claude.ai/chat/${convId}`,
      messages,
    };
  }

  // Lists Claude chats and tags them with their project name when there is one.
  async function listClaudeConversations() {
    const orgId = await getClaudeOrgId();
    if (!orgId) return [];
    const projectMap = new Map();
    try {
      const pres = await pageFetch(
        `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/projects`,
        { credentials: 'include' }
      );
      if (pres.ok) {
        const projs = await pres.json();
        if (Array.isArray(projs)) {
          for (const p of projs) {
            if (p && p.uuid && p.name) projectMap.set(p.uuid, p.name);
          }
        }
      }
    } catch (_) {}

    try {
      const res = await pageFetch(
        `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/chat_conversations`,
        { credentials: 'include' }
      );
      if (!res.ok) return [];
      const data = await res.json();
      if (!Array.isArray(data)) return [];
      return data
        .filter((c) => c && c.uuid)
        .map((c) => ({
          id: c.uuid,
          title: c.name || t('ai_untitled_claude_chat'),
          updated: formatShortDate(c.updated_at || c.created_at),
          project: (c.project && c.project.name) || (c.project_uuid && projectMap.get(c.project_uuid)) || 'General',
          url: `https://claude.ai/chat/${c.uuid}`,
        }));
    } catch (_) {
      return [];
    }
  }

  // ---------- Clean DOM-to-Markdown Converter ----------
  // Guesses a code block's language from its class name or the little label above it.
  function extractCodeLanguage(preEl) {
    const code = preEl.querySelector('code');
    if (code) {
      const m = (code.className || '').match(/language-([a-zA-Z0-9_+#.-]+)/);
      if (m) return m[1];
    }
    const header = preEl.querySelector('[class*="lang"], span');
    if (header && header.textContent) {
      const candidate = header.textContent.trim().toLowerCase();
      if (/^[a-z0-9_+#.-]{1,18}$/.test(candidate) && candidate !== 'copy' && candidate !== 'copy code') {
        return candidate;
      }
    }
    return '';
  }

  // Last-resort converter from page HTML to Markdown, for sites with no API we can use. It handles the common cases and politely ignores the rest.
  function domToMarkdown(root) {
    if (!root) return '';

    function walk(node, listDepth = 0) {
      if (!node) return '';
      if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
      if (node.nodeType !== Node.ELEMENT_NODE) return '';

      const tag = node.tagName.toLowerCase();
      if (
        tag === 'button' ||
        tag === 'svg' ||
        tag === 'style' ||
        tag === 'script' ||
        tag === 'noscript' ||
        node.getAttribute('aria-hidden') === 'true' ||
        node.classList.contains('sr-only') ||
        node.classList.contains('cdk-visually-hidden')
      ) {
        return '';
      }

      if (tag === 'pre') {
        const lang = extractCodeLanguage(node);
        const codeEl = node.querySelector('code') || node;
        const codeText = (codeEl.textContent || '').replace(/\n$/, '');
        return `\n\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
      }

      if (tag === 'code') {
        const txt = (node.textContent || '').trim();
        return txt ? `\`${txt.replace(/`/g, '\\`')}\`` : '';
      }

      if (tag === 'br') return '\n';
      if (tag === 'hr') return '\n\n---\n\n';

      const childrenText = () =>
        Array.from(node.childNodes)
          .map((c) => walk(c, listDepth))
          .join('');

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const txt = childrenText().trim();
        return txt ? `\n\n${'#'.repeat(level)} ${txt}\n\n` : '';
      }
      if (tag === 'strong' || tag === 'b') {
        const txt = childrenText().trim();
        return txt ? `**${txt}**` : '';
      }
      if (tag === 'em' || tag === 'i') {
        const txt = childrenText().trim();
        return txt ? `*${txt}*` : '';
      }
      if (tag === 'del' || tag === 's') {
        const txt = childrenText().trim();
        return txt ? `~~${txt}~~` : '';
      }
      if (tag === 'a') {
        const href = node.getAttribute('href') || '';
        const txt = childrenText().trim() || href;
        if (href && /^https?:\/\//i.test(href)) return `[${txt}](${href})`;
        return txt;
      }
      if (tag === 'blockquote') {
        const txt = childrenText().trim();
        if (!txt) return '';
        return `\n\n${txt.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      }
      if (tag === 'ul' || tag === 'ol') {
        const items = Array.from(node.children).filter((c) => c.tagName && c.tagName.toLowerCase() === 'li');
        const indent = '  '.repeat(listDepth);
        const lines = items.map((li, i) => {
          const prefix = tag === 'ol' ? `${i + 1}. ` : '- ';
          const body = Array.from(li.childNodes)
            .map((c) => walk(c, listDepth + 1))
            .join('')
            .trim()
            .replace(/\n+/g, '\n' + indent + '  ');
          return `${indent}${prefix}${body}`;
        });
        return `\n\n${lines.join('\n')}\n\n`;
      }
      if (tag === 'table') {
        const rows = Array.from(node.querySelectorAll('tr')).map((tr) =>
          Array.from(tr.children).map((cell) =>
            (cell.textContent || '').trim().replace(/\|/g, '\\|').replace(/\s+/g, ' ')
          )
        );
        if (!rows.length) return '';
        const colCount = Math.max(...rows.map((r) => r.length));
        const padRow = (r) => {
          const out = r.slice();
          while (out.length < colCount) out.push('');
          return `| ${out.join(' | ')} |`;
        };
        const mdRows = [padRow(rows[0]), `| ${Array(colCount).fill('---').join(' | ')} |`];
        for (let i = 1; i < rows.length; i++) mdRows.push(padRow(rows[i]));
        return `\n\n${mdRows.join('\n')}\n\n`;
      }
      if (tag === 'p') {
        return `\n\n${childrenText().trim()}\n\n`;
      }
      return childrenText();
    }

    return walk(root)
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // Puts nodes in the order they appear on the page.
  function sortByDocumentOrder(nodes) {
    return nodes.slice().sort((a, b) => {
      if (a === b) return 0;
      const pos = a.compareDocumentPosition(b);
      return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
  }

  // Drops nodes nested inside other matches, so a message isn't exported twice.
  function filterTopLevel(arr) {
    return arr.filter((n) => !arr.some((other) => other !== n && other.contains(n)));
  }

  // ---------- DOM Fallback Extractors ----------
  // DOM fallbacks. Site markup changes without warning, so each extractor tries several selectors, newest first.
  function extractChatGptDom() {
    const title = (document.title || 'ChatGPT Conversation').replace(/\s*[-|]\s*ChatGPT\s*$/i, '').trim();
    const messages = [];

    // 1) Classic attribute
    let nodes = Array.from(document.querySelectorAll('[data-message-author-role]'));
    if (nodes.length > 0) {
      for (const node of nodes) {
        const roleRaw = (node.getAttribute('data-message-author-role') || '').toLowerCase();
        if (roleRaw !== 'user' && roleRaw !== 'assistant') continue;
        const contentRoot = node.querySelector('.markdown, [class*="markdown"], .whitespace-pre-wrap') || node;
        const markdown = domToMarkdown(contentRoot);
        const plain = (contentRoot.textContent || '').trim();
        if (markdown || plain) messages.push({ role: roleRaw, markdown: markdown || plain, plain: plain || markdown });
      }
      if (messages.length > 0) return { title, messages };
    }

    // 2) Conversation turn containers (2025/2026 ChatGPT & Projects)
    const turns = Array.from(document.querySelectorAll('article[data-testid^="conversation-turn"], section[data-testid^="conversation-turn"], div[data-testid^="conversation-turn"], main article'));
    if (turns.length > 0) {
      turns.forEach((turn, idx) => {
        const turnAttr = (turn.getAttribute('data-turn') || '').toLowerCase();
        const heading = turn.querySelector('h5, h6, .sr-only');
        const hTxt = (heading ? heading.textContent : '').toLowerCase();
        let role = 'assistant';
        if (
          turnAttr === 'user' ||
          turn.querySelector('.user-message-bubble-color, [data-message-author-role="user"]') ||
          /you said|você disse|user/i.test(hTxt)
        ) {
          role = 'user';
        } else if (
          turnAttr === 'assistant' ||
          turn.querySelector('.agent-turn, .markdown, [class*="markdown"]') ||
          /chatgpt|assistant/i.test(hTxt)
        ) {
          role = 'assistant';
        } else {
          role = idx % 2 === 0 ? 'user' : 'assistant';
        }
        const root = turn.querySelector('.markdown, [class*="markdown"], .whitespace-pre-wrap') || turn;
        const markdown = domToMarkdown(root);
        const plain = (root.textContent || '').trim();
        if (markdown || plain) messages.push({ role, markdown: markdown || plain, plain: plain || markdown });
      });
    }

    return { title: title || 'ChatGPT Conversation', messages };
  }

  // Claude from the page: user and assistant nodes merged back into reading order.
  function extractClaudeDom() {
    const title = (document.title || 'Claude Conversation').replace(/\s*[-|]\s*Claude\s*$/i, '').trim();
    const userNodes = filterTopLevel(Array.from(document.querySelectorAll('[data-testid="user-message"]')));
    const assistantSelectors = [
      '.font-claude-response',
      '.font-claude-message',
      '[data-testid="assistant-message"]',
      'div[class*="font-claude-response"]',
    ];
    let assistantNodes = [];
    for (const sel of assistantSelectors) {
      const found = filterTopLevel(Array.from(document.querySelectorAll(sel)));
      if (found.length > 0) {
        assistantNodes = found;
        break;
      }
    }

    const combined = [
      ...userNodes.map((node) => ({ role: 'user', node })),
      ...assistantNodes.map((node) => ({ role: 'assistant', node })),
    ].sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));

    const messages = [];
    for (const item of combined) {
      const markdown = domToMarkdown(item.node);
      const plain = (item.node.textContent || '').trim();
      if (markdown || plain) messages.push({ role: item.role, markdown: markdown || plain, plain: plain || markdown });
    }
    return { title: title || 'Claude Conversation', messages };
  }

  // Gemini uses custom elements (user-query, model-response); we read those.
  function extractGeminiDom() {
    const titleEl = document.querySelector('.conversation-title, [data-test-id="conversation-title"]');
    const title = (
      (titleEl && titleEl.textContent) ||
      (document.title || 'Gemini Conversation').replace(/\s*[-|]\s*(Google\s+)?Gemini\s*$/i, '')
    ).trim();

    const userEls = filterTopLevel(Array.from(document.querySelectorAll('user-query, .user-query-container, [data-test-id="user-query"]')));
    const modelEls = filterTopLevel(Array.from(document.querySelectorAll('model-response, .model-response-text, [data-test-id="model-response"]')));

    const all = [
      ...userEls.map((node) => ({ role: 'user', node })),
      ...modelEls.map((node) => ({ role: 'assistant', node })),
    ];
    const orderedNodes = sortByDocumentOrder(all.map((x) => x.node));
    const roleMap = new Map(all.map((x) => [x.node, x.role]));
    const messages = [];
    for (const node of orderedNodes) {
      const role = roleMap.get(node);
      const target =
        role === 'user'
          ? (node.querySelector('.query-text, .user-query-bubble-with-background, p') || node)
          : (node.querySelector('message-content, .markdown, .model-response-text') || node);
      const markdown = domToMarkdown(target);
      const plain = (target.textContent || '').trim();
      if (markdown || plain) messages.push({ role, markdown: markdown || plain, plain: plain || markdown });
    }
    return { title: title || 'Gemini Conversation', messages };
  }

  // Grok has the vaguest markup of the bunch, so roles are guessed from classes and, as a last resort, from alternation.
  function extractGrokDom() {
    const title = (document.title || 'Grok Conversation').replace(/\s*[-|/]\s*(Grok|X)\s*$/i, '').trim();
    const bubbles = filterTopLevel(Array.from(document.querySelectorAll('.message-bubble, [data-testid="message"], [class*="response-content-markdown"]')));
    const messages = [];
    const list = bubbles.length > 0
      ? bubbles
      : filterTopLevel(Array.from(document.querySelectorAll('main [dir="auto"], main .prose, main [class*="markdown"]')));
    list.forEach((node, idx) => {
      const cls = (node.className || '') + ' ' + ((node.parentElement && node.parentElement.className) || '');
      const isUser = /items-end|justify-end|user|bg-surface-l2/i.test(cls) || (!node.querySelector('.response-content-markdown, pre, table') && idx % 2 === 0);
      const markdown = domToMarkdown(node);
      const plain = (node.textContent || '').trim();
      if (plain.length < 2) return;
      messages.push({ role: isUser ? 'user' : 'assistant', markdown: markdown || plain, plain });
    });
    return { title: title || 'Grok Conversation', messages };
  }

  // Perplexity threads: questions are headings, answers are prose blocks.
  function extractPerplexityDom() {
    const title = (document.title || 'Perplexity Thread').replace(/\s*[-|]\s*Perplexity\s*$/i, '').trim();
    const qNodes = filterTopLevel(Array.from(document.querySelectorAll('h1, [class*="query"], [data-testid="query-text"]')));
    const aNodes = filterTopLevel(Array.from(document.querySelectorAll('.prose, [class*="markdown-content"]')));
    const all = [
      ...qNodes.map((node) => ({ role: 'user', node })),
      ...aNodes.map((node) => ({ role: 'assistant', node })),
    ];
    const ordered = sortByDocumentOrder(all.map((x) => x.node));
    const roleMap = new Map(all.map((x) => [x.node, x.role]));
    const messages = [];
    for (const node of ordered) {
      const markdown = domToMarkdown(node);
      const plain = (node.textContent || '').trim();
      if (markdown || plain) messages.push({ role: roleMap.get(node), markdown: markdown || plain, plain: plain || markdown });
    }
    return { title: title || 'Perplexity Thread', messages };
  }

  // Reads the open chat: session API first (it sees the whole chat, even parts the page hasn't rendered), DOM second.
  async function extractCurrentConversation() {
    const platform = detectPlatform();
    let res = null;

    // Prefer same-origin local session API for ChatGPT & Claude (works even in Projects & virtualized DOM!)
    if (platform.id === 'chatgpt') {
      const cid = getChatGptCurrentId();
      if (cid) {
        try { res = await fetchChatGptConversation(cid, includeThinking); } catch (_) {}
      }
      if (!res || !res.messages || res.messages.length === 0) {
        res = extractChatGptDom();
      }
    } else if (platform.id === 'claude') {
      const cid = getClaudeCurrentId();
      if (cid) {
        try { res = await fetchClaudeConversation(cid, includeThinking); } catch (_) {}
      }
      if (!res || !res.messages || res.messages.length === 0) {
        res = extractClaudeDom();
      }
    } else if (platform.id === 'gemini') {
      res = extractGeminiDom();
    } else if (platform.id === 'grok') {
      res = extractGrokDom();
    } else if (platform.id === 'perplexity') {
      res = extractPerplexityDom();
    } else {
      res = { title: document.title || 'Conversation', messages: [] };
    }

    const messages = (res && res.messages ? res.messages : []).map((m, idx) => ({
      index: idx + 1,
      role: m.role,
      markdown: m.markdown,
      plain: m.plain,
      searchText: normalizeSearch(m.plain),
    }));

    return {
      platform,
      title: (res && res.title) || `${platform.name} Conversation`,
      url: location.href,
      exportedAt: new Date().toISOString(),
      messages,
    };
  }

  // ---------- Formatters (MD / TXT / JSON / Printable HTML + Batch) ----------
  // Formatters. English labels in the files are deliberate: they are file formats, and existing exports should keep matching.
  function formatMarkdownExport(conv, msgs, withFrontmatter) {
    const lines = [];
    if (withFrontmatter) {
      lines.push('---');
      lines.push(`title: "${conv.title.replace(/"/g, '\\"')}"`);
      lines.push(`platform: ${conv.platform.name}`);
      lines.push(`url: ${conv.url}`);
      lines.push(`exported_at: ${conv.exportedAt}`);
      lines.push(`messages: ${msgs.length}`);
      lines.push('---', '');
    }
    lines.push(`# ${conv.title}`, '', `- **Platform:** ${conv.platform.name}`, `- **Source:** ${conv.url}`, `- **Exported:** ${conv.exportedAt.slice(0, 10)}`, '', '---', '');
    for (const m of msgs) {
      lines.push(m.role === 'user' ? '## User' : `## ${conv.platform.name}`, '', m.markdown, '', '---', '');
    }
    return lines.join('\n');
  }

  // Plain text with [USER] / [PLATFORM] headings.
  function formatPlainExport(conv, msgs) {
    const blocks = [
      `${conv.title} (${conv.platform.name})`,
      `URL: ${conv.url}`,
      `Exported: ${conv.exportedAt.slice(0, 10)}`,
      '========================================',
      '',
    ];
    for (const m of msgs) {
      blocks.push(`[${m.role === 'user' ? 'USER' : conv.platform.name.toUpperCase()}]`, m.plain, '', '----------------------------------------', '');
    }
    return blocks.join('\n');
  }

  // JSON with a stable shape: only these keys, so scripts that read old exports keep working.
  function formatJsonExport(conv, msgs) {
    return JSON.stringify(
      {
        title: conv.title,
        platform: conv.platform.name,
        url: conv.url,
        exportedAt: conv.exportedAt,
        messageCount: msgs.length,
        messages: msgs.map(({ index, role, markdown, plain }) => ({ index, role, markdown, plain })),
      },
      null,
      2
    );
  }

  // A self-contained HTML page. Press Ctrl+P and the browser does the PDF part for you.
  function formatHtmlExport(conv, msgs) {
    const itemsHtml = msgs
      .map((m) => {
        const isUser = m.role === 'user';
        const roleLabel = isUser ? 'User' : conv.platform.name;
        const body = escapeHtml(m.markdown).replace(/\n/g, '<br>');
        return `<section class="msg ${isUser ? 'user' : 'assistant'}"><div class="role">${escapeHtml(roleLabel)}</div><div class="content">${body}</div></section>`;
      })
      .join('\n');

    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(conv.title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 820px; margin: 32px auto; padding: 0 20px; color: #181c24; line-height: 1.6; }
  header { border-bottom: 2px solid #e5e7eb; padding-bottom: 14px; margin-bottom: 22px; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .meta { font-size: 13px; color: #5b6474; }
  .msg { border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; }
  .msg.user { background: #f8fafc; border-left: 4px solid #2563eb; }
  .msg.assistant { background: #fff; border-left: 4px solid ${conv.platform.color}; }
  .role { font-size: 11.5px; font-weight: 700; text-transform: uppercase; color: #475569; margin-bottom: 6px; }
  .content { font-size: 14px; word-break: break-word; }
  @media print { body { margin: 0; } .msg { break-inside: avoid; } }
</style></head><body>
  <header><h1>${escapeHtml(conv.title)}</h1><div class="meta">${escapeHtml(conv.platform.name)} · Exported ${escapeHtml(conv.exportedAt.slice(0, 10))} · ${escapeHtml(conv.url)}</div></header>
  ${itemsHtml}
</body></html>`;
  }

  // ---------- Scoped Styles (Compact & Clean) ----------
  // All CSS lives here and is injected once. Class names are prefixed ai-ce- so we don't fight the host site's styles (we would lose).
  const STYLES = `
    .ai-ce-header-btn {
      appearance: none;
      border: 1px solid rgba(99, 102, 241, 0.78);
      background: linear-gradient(135deg, #4338ca 0%, #6366f1 100%);
      color: #ffffff !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12.5px;
      font-weight: 700;
      height: 34px;
      padding: 0 12px;
      border-radius: 999px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      align-self: center;
      vertical-align: middle;
      flex-shrink: 0;
      box-sizing: border-box;
      position: relative;
      z-index: 2;
      pointer-events: auto;
      gap: 6px;
      margin: 0 6px;
      white-space: nowrap;
      line-height: 1;
      box-shadow: 0 2px 10px rgba(79, 70, 229, 0.35);
      transition: transform 0.12s ease, filter 0.14s ease;
    }
    .ai-ce-header-btn:hover { filter: brightness(1.08); transform: translateY(-1px); }
    .ai-ce-header-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #a5f3fc;
      flex-shrink: 0;
    }

    /* Native sidebar button for Claude left menu */
    .ai-ce-sidebar-btn {
      appearance: none;
      border: 1px solid rgba(99, 102, 241, 0.35);
      background: rgba(99, 102, 241, 0.12);
      color: inherit;
      width: calc(100% - 16px);
      margin: 6px 8px;
      padding: 7px 10px;
      border-radius: 8px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 8px;
      text-align: left;
    }
    .ai-ce-sidebar-btn:hover { background: rgba(99, 102, 241, 0.24); }

    .ai-ce-menu-item {
      appearance: none;
      border: none;
      border-top: 1px solid rgba(128, 128, 128, 0.22);
      background: transparent;
      color: inherit;
      width: 100%;
      text-align: left;
      padding: 8px 12px;
      margin-top: 4px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      border-radius: 6px;
    }
    .ai-ce-menu-item:hover { background: rgba(99, 102, 241, 0.16); }
    .ai-ce-menu-tag { font-size: 10.5px; opacity: 0.75; font-weight: 500; }

    #ai-ce-launcher {
      position: fixed;
      top: 12px;
      right: 18px;
      z-index: 99990;
      display: none;
      align-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #ai-ce-launcher.ai-ce-visible { display: flex; }
    #ai-ce-launcher.ai-ce-collapsed { right: 0; }
    .ai-ce-pill {
      display: inline-flex;
      align-items: center;
      background: linear-gradient(135deg, #1e293b 0%, #4f46e5 100%);
      border-radius: 999px;
      box-shadow: 0 4px 16px rgba(79, 70, 229, 0.35);
      overflow: hidden;
    }
    .ai-ce-open-btn {
      appearance: none; border: none; background: transparent; color: #fff;
      font-size: 12.5px; font-weight: 600; padding: 8px 12px; cursor: pointer; font-family: inherit;
    }
    .ai-ce-hide-btn {
      appearance: none; border: none; border-left: 1px solid rgba(255,255,255,0.25);
      background: transparent; color: rgba(255,255,255,0.9); font-size: 14px; padding: 8px 10px; cursor: pointer;
    }
    .ai-ce-tab-btn {
      appearance: none; border: none; background: linear-gradient(135deg, #1e293b 0%, #4f46e5 100%);
      color: #fff; font-size: 11.5px; font-weight: 700; padding: 8px 10px 8px 12px;
      border-radius: 999px 0 0 999px; cursor: pointer;
    }

    #ai-ce-backdrop {
      position: fixed;
      inset: 0;
      z-index: 99999;
      background: rgba(12, 15, 24, 0.72); /* no blur: it repaints the whole screen for every word the AI types */
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color-scheme: light;
    }
    #ai-ce-backdrop.ai-ce-open { display: flex; }

    #ai-ce-modal {
      width: min(900px, 96vw);
      height: min(84vh, 720px);
      background: #f8f9fc;
      color: #181c24;
      border-radius: 14px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.38);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      border: 1px solid rgba(0, 0, 0, 0.08);
    }

    .ai-ce-header {
      background: #ffffff;
      padding: 10px 16px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .ai-ce-head-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
    .ai-ce-badge {
      display: inline-flex; align-items: center; font-size: 11px; font-weight: 700;
      color: #ffffff; padding: 2px 8px; border-radius: 999px; flex-shrink: 0;
    }
    .ai-ce-title {
      font-size: 14.5px; font-weight: 700; margin: 0; color: #12151c;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .ai-ce-tabs {
      display: inline-flex;
      background: #e8ecf6;
      padding: 3px;
      border-radius: 10px;
      gap: 4px;
      flex-shrink: 0;
    }
    .ai-ce-tab {
      appearance: none; border: 1px solid transparent; background: transparent; color: #334155;
      font-size: 12px; font-weight: 700; padding: 5px 12px; border-radius: 7px; cursor: pointer; font-family: inherit;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .ai-ce-tab:hover:not(.active) { background: rgba(79, 70, 229, 0.1); color: #3730a3; }
    .ai-ce-tab.ai-ce-tab-batch:not(.active) {
      background: #eef2ff;
      border-color: #c7d2fe;
      color: #4338ca;
    }
    .ai-ce-tab.active {
      background: #4f46e5;
      color: #ffffff;
      box-shadow: 0 2px 6px rgba(79, 70, 229, 0.28);
    }
    .ai-ce-select {
      padding: 5px 8px; border: 1px solid #cfd6e1; border-radius: 7px; font-size: 11.5px;
      font-weight: 600; background: #fff; color: #181c24; font-family: inherit; max-width: 155px;
    }
    .ai-ce-num-wrap {
      display: inline-flex; align-items: center; gap: 4px; background: #fff;
      border: 1px solid #cfd6e1; border-radius: 7px; padding: 2px 4px 2px 7px; font-size: 11.5px; color: #475569; font-weight: 600;
    }
    .ai-ce-num-input {
      width: 44px; border: none; outline: none; font-size: 12px; font-weight: 700;
      color: #111827; background: transparent; text-align: center; font-family: inherit;
    }
    .ai-ce-proj-tag {
      font-size: 10.5px; font-weight: 600; padding: 1px 7px; border-radius: 999px;
      background: #eef2ff; color: #4338ca; flex-shrink: 0; max-width: 140px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .ai-ce-close {
      appearance: none; border: 1px solid #e2e5ec; background: #fff; color: #495163;
      width: 28px; height: 28px; border-radius: 7px; font-size: 15px; cursor: pointer; flex-shrink: 0;
    }
    .ai-ce-close:hover { background: #f2f4f8; color: #111; }

    .ai-ce-bar {
      background: #ffffff;
      padding: 8px 16px;
      border-bottom: 1px solid #e6e8ee;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .ai-ce-search {
      flex: 1 1 180px; min-width: 140px; padding: 6px 10px;
      border: 1px solid #d5dae4; border-radius: 7px; font-size: 12.5px;
      background: #f9fafc; color: #181c24; outline: none; font-family: inherit;
    }
    .ai-ce-search:focus { border-color: #4f46e5; background: #fff; }
    .ai-ce-check {
      display: inline-flex; align-items: center; gap: 4px; font-size: 12px;
      color: #363e4d; cursor: pointer; user-select: none;
    }
    .ai-ce-btn-group { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
    .ai-ce-btn {
      appearance: none; border: 1px solid #cfd6e1; background: #fff; color: #181c24;
      font-size: 11.5px; font-weight: 600; padding: 5px 9px; border-radius: 7px; cursor: pointer; font-family: inherit;
    }
    .ai-ce-btn:hover:not(:disabled) { background: #e8edf5; }
    .ai-ce-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .ai-ce-btn-primary { background: #4f46e5; border-color: #4f46e5; color: #fff; }
    .ai-ce-btn-primary:hover:not(:disabled) { background: #4338ca; }
    .ai-ce-btn-danger { background: #ef4444; border-color: #ef4444; color: #fff; }

    /* Compact 1-line hover help strip */
    .ai-ce-help-strip {
      background: #f2f5fb;
      border-bottom: 1px solid #e4e8f1;
      padding: 5px 16px;
      font-size: 11.5px;
      color: #475569;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ai-ce-help-strip strong { color: #1e293b; }

    .ai-ce-body {
      flex: 1;
      overflow-y: auto;
      padding: 10px 16px;
      min-height: 0;
    }
    .ai-ce-empty { text-align: center; padding: 36px 20px; color: #556074; font-size: 13px; line-height: 1.5; }
    .ai-ce-list { display: flex; flex-direction: column; gap: 7px; }
    .ai-ce-msg {
      background: #fff; border: 1px solid #e4e8f0; border-radius: 9px; padding: 9px 12px;
      content-visibility: auto; contain-intrinsic-size: auto 150px; /* messages off screen cost nothing until you scroll to them */
    }
    .ai-ce-msg.user { border-left: 3px solid #2563eb; background: #fbfdff; }
    .ai-ce-msg.assistant { border-left: 3px solid #4f46e5; }
    .ai-ce-msg-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
    .ai-ce-role { font-size: 10.5px; font-weight: 700; text-transform: uppercase; color: #475569; }
    .ai-ce-msg-copy {
      appearance: none; border: 1px solid #dce2ec; background: #f8fafc; color: #334155;
      font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 5px; cursor: pointer;
    }
    .ai-ce-msg-text {
      font-size: 12.5px; line-height: 1.48; color: #1c222e; white-space: pre-wrap; word-break: break-word;
      max-height: 190px; overflow-y: auto;
    }

    /* Batch All Chats rows */
    .ai-ce-chat-row {
      display: flex; align-items: center; gap: 10px; padding: 8px 11px;
      background: #fff; border: 1px solid #e4e8f0; border-radius: 9px; cursor: pointer;
      content-visibility: auto; contain-intrinsic-size: auto 38px;
    }
    .ai-ce-chat-row:hover { border-color: #c7d2fe; background: #fafbff; }
    .ai-ce-chat-row.checked { border-color: #6366f1; background: #eef2ff; }
    .ai-ce-chat-title { flex: 1; font-size: 13px; font-weight: 600; color: #161b26; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ai-ce-chat-date { font-size: 11.5px; color: #64748b; flex-shrink: 0; }
    .ai-ce-chat-open {
      font-size: 11px; color: #4f46e5; text-decoration: none; font-weight: 600; flex-shrink: 0;
      border: 1px solid #dbe2ff; padding: 2px 7px; border-radius: 6px; background: #fff;
    }

    /* Compact unified SaudaLabs Ko-fi footer */
    .ai-ce-footer { border-top: 1px solid #e6e8ee; background: #fff; padding: 8px 16px; }
    .ai-ce-kofi-card {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      background: #f6fbfe; border: 1px solid #d5edf9; border-radius: 9px; padding: 7px 11px; flex-wrap: wrap;
    }
    .ai-ce-kofi-text { font-size: 12px; color: #4a5568; flex: 1 1 260px; }
    .ai-ce-kofi-title { font-weight: 700; color: #1f2430; margin-right: 6px; }
    .ai-ce-kofi-actions { display: flex; align-items: center; gap: 6px; }
    .ai-ce-kofi-link {
      text-decoration: none; background: #29abe0; color: #fff; font-weight: 600;
      font-size: 11.5px; padding: 5px 10px; border-radius: 7px; white-space: nowrap;
    }
    .ai-ce-kofi-dismiss {
      appearance: none; border: none; background: transparent; color: #7b8498;
      font-size: 13px; cursor: pointer; padding: 3px 5px;
    }
    .ai-ce-footer-mini {
      display: flex; align-items: center; justify-content: space-between;
      font-size: 11.5px; color: #6b7486; gap: 10px; flex-wrap: wrap;
    }
    .ai-ce-footer-mini a { color: #1d8ec2; text-decoration: none; font-weight: 600; }
  `;

  // Adds the stylesheet to the page once.
  function injectStyles() {
    if (document.getElementById('ai-ce-styles')) return;
    const style = document.createElement('style');
    style.id = 'ai-ce-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- App State ----------
  // App state: plain variables, no framework. Render functions read these and redraw.
  let activeTab = 'current'; // 'current' | 'all'
  let convData = null;
  let isLoadingCurrent = false;
  let searchQuery = '';
  let includeUser = true;
  let includeAssistant = true;
  let withFrontmatter = readPref(STORAGE_KEYS.yamlFrontmatter, false);
  let includeThinking = readPref(STORAGE_KEYS.includeThinking, false);
  let btnHidden = readPref(STORAGE_KEYS.btnHidden, false);
  let kofiDismissed = readPref(STORAGE_KEYS.kofiDismissed, false);

  // Batch All Chats state
  let allChats = [];
  let selectedChatIds = new Set();
  let batchSearch = '';
  let selectedProject = 'ALL';
  let latestCount = 20;
  let isLoadingChats = false;
  let isBatchExporting = false;
  let batchStopRequested = false;
  let batchStatus = '';
  let chatgptOffset = 0;

  let launcher = null;
  let backdrop = null;
  let badgeEl = null;
  let titleEl = null;
  let tabCurrentBtn = null;
  let tabAllBtn = null;
  let controlsBar = null;
  let helpStrip = null;
  let bodyArea = null;
  let footerArea = null;

  // The thin help strip under the toolbar: a bold title and a one-line explanation.
  function setHelp(title, body) {
    if (!helpStrip) return;
    helpStrip.replaceChildren();
    const span = el('span');
    if (title) {
      span.appendChild(el('strong', '', title + ' — '));
    }
    span.appendChild(document.createTextNode(body));
    helpStrip.appendChild(span);
  }

  // What the help strip says when nothing is hovered: counts for the current tab.
  function defaultHelpText() {
    if (activeTab === 'all') {
      const n = selectedChatIds.size;
      setHelp(
        n ? t(n === 1 ? 'ai_help_selected_one' : 'ai_help_selected_other', n) : t('ai_help_found', allChats.length),
        batchStatus || t('ai_help_batch_default')
      );
      return;
    }
    const msgs = getFilteredMessages();
    const words = msgs.reduce((acc, m) => acc + m.plain.split(/\s+/).filter(Boolean).length, 0);
    setHelp(
      t('ai_help_msgs_words', msgs.length, words.toLocaleString(uiLocale())),
      t('ai_help_hover')
    );
  }

  // Applies the role checkboxes and the search box to the loaded messages.
  function getFilteredMessages() {
    if (!convData) return [];
    const q = normalizeSearch(searchQuery.trim());
    return convData.messages.filter((m) => {
      if (m.role === 'user' && !includeUser) return false;
      if (m.role === 'assistant' && !includeAssistant) return false;
      if (q && !m.searchText.includes(q)) return false;
      return true;
    });
  }

  // The floating pill shown when the native placement can't find a spot. It can collapse into a small edge tab.
  function renderLauncher() {
    if (!launcher) return;
    launcher.replaceChildren();
    launcher.classList.toggle('ai-ce-collapsed', btnHidden);
    if (btnHidden) {
      const tab = el('button', 'ai-ce-tab-btn', t('ai_launcher_tab'));
      tab.type = 'button';
      tab.onclick = () => {
        btnHidden = false;
        writePref(STORAGE_KEYS.btnHidden, false);
        renderLauncher();
        openModal('current');
      };
      launcher.appendChild(tab);
      return;
    }
    const pill = el('div', 'ai-ce-pill');
    const openBtn = el('button', 'ai-ce-open-btn', t('ai_export_chat'));
    openBtn.type = 'button';
    openBtn.onclick = () => openModal('current');
    const hideBtn = el('button', 'ai-ce-hide-btn', '×');
    hideBtn.type = 'button';
    hideBtn.onclick = (e) => {
      e.stopPropagation();
      btnHidden = true;
      writePref(STORAGE_KEYS.btnHidden, true);
      renderLauncher();
    };
    pill.append(openBtn, hideBtn);
    launcher.appendChild(pill);
  }

  // Ko-fi card until dismissed, a quiet one-line footer afterwards.
  function renderFooter() {
    if (!footerArea) return;
    footerArea.replaceChildren();
    if (!kofiDismissed) {
      const card = el('div', 'ai-ce-kofi-card');
      const textBox = el('div', 'ai-ce-kofi-text');
      textBox.appendChild(el('span', 'ai-ce-kofi-title', t('ai_kofi_title')));
      textBox.appendChild(document.createTextNode(t('ai_kofi_text')));
      const actions = el('div', 'ai-ce-kofi-actions');
      const link = el('a', 'ai-ce-kofi-link', t('ai_kofi_support'));
      link.href = KOFI_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const dismiss = el('button', 'ai-ce-kofi-dismiss', '✕');
      dismiss.type = 'button';
      dismiss.onclick = () => {
        kofiDismissed = true;
        writePref(STORAGE_KEYS.kofiDismissed, true);
        renderFooter();
      };
      actions.append(link, dismiss);
      card.append(textBox, actions);
      footerArea.appendChild(card);
    } else {
      const mini = el('div', 'ai-ce-footer-mini');
      mini.appendChild(el('span', '', t('ai_footer_local')));
      const supportLink = el('a', '', t('ai_footer_support'));
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.appendChild(supportLink);
      footerArea.appendChild(mini);
    }
  }

  // Briefly swaps a button's label (Saved, Copied...) and puts it back.
  function flashButton(btn, label) {
    const orig = btn.textContent;
    btn.textContent = label;
    setTimeout(() => { btn.textContent = orig; }, 1300);
  }

  // Builds the toolbar of the 'Current Chat' tab; the message list is drawn by renderCurrentMessages.
  function renderCurrentTab() {
    controlsBar.replaceChildren();
    bodyArea.replaceChildren();

    const search = el('input', 'ai-ce-search');
    search.type = 'search';
    search.value = searchQuery;
    search.placeholder = t('ai_search_messages');
    search.oninput = () => {
      searchQuery = search.value;
      renderCurrentMessages();
    };

    const mkCheck = (label, checked, onChange) => {
      const lbl = el('label', 'ai-ce-check');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.onchange = () => onChange(cb.checked);
      lbl.append(cb, document.createTextNode(label));
      return lbl;
    };

    const userChk = mkCheck(t('ai_chk_user'), includeUser, (v) => { includeUser = v; renderCurrentMessages(); });
    const asstChk = mkCheck(t('ai_chk_ai'), includeAssistant, (v) => { includeAssistant = v; renderCurrentMessages(); });
    const thinkChk = mkCheck(t('ai_chk_thinking'), includeThinking, (v) => {
      includeThinking = v;
      writePref(STORAGE_KEYS.includeThinking, v);
      loadCurrentChat();
    });
    thinkChk.title = t('ai_thinking_tip');
    const fmChk = mkCheck('YAML', withFrontmatter, (v) => { withFrontmatter = v; writePref(STORAGE_KEYS.yamlFrontmatter, v); });

    const btnGroup = el('div', 'ai-ce-btn-group');
    const makeBtn = (label, cls, helpTitle, helpBody, onClick) => {
      const b = el('button', 'ai-ce-btn' + (cls ? ' ' + cls : ''), label);
      b.type = 'button';
      b.title = helpBody;
      b.onmouseenter = () => setHelp(helpTitle, helpBody);
      b.onfocus = () => setHelp(helpTitle, helpBody);
      b.onclick = onClick;
      return b;
    };

    const copyMd = makeBtn(t('ai_copy_md'), 'ai-ce-btn-primary', t('ai_help_copy_title'), t('ai_help_copy_body'), async () => {
      const msgs = getFilteredMessages();
      if (!msgs.length) return;
      const ok = await copyToClipboard(formatMarkdownExport(convData, msgs, withFrontmatter));
      flashButton(copyMd, ok ? t('ai_flash_copied') : t('ai_flash_failed'));
    });
    const dlMd = makeBtn('.md', '', t('ai_help_md_title'), t('ai_help_md_body'), () => {
      const msgs = getFilteredMessages();
      if (!msgs.length) return;
      downloadBlob(`${safeFilename(convData.title)}.md`, formatMarkdownExport(convData, msgs, withFrontmatter), 'text/markdown;charset=utf-8');
      flashButton(dlMd, t('ai_flash_saved'));
    });
    const dlTxt = makeBtn('.txt', '', t('ai_help_txt_title'), t('ai_help_txt_body'), () => {
      const msgs = getFilteredMessages();
      if (!msgs.length) return;
      downloadBlob(`${safeFilename(convData.title)}.txt`, formatPlainExport(convData, msgs), 'text/plain;charset=utf-8');
      flashButton(dlTxt, t('ai_flash_saved'));
    });
    const dlJson = makeBtn('.json', '', t('ai_help_json_title'), t('ai_help_json_body'), () => {
      const msgs = getFilteredMessages();
      if (!msgs.length) return;
      downloadBlob(`${safeFilename(convData.title)}.json`, formatJsonExport(convData, msgs), 'application/json;charset=utf-8');
      flashButton(dlJson, t('ai_flash_saved'));
    });
    const dlHtml = makeBtn('.html', '', t('ai_help_html_title'), t('ai_help_html_body'), () => {
      const msgs = getFilteredMessages();
      if (!msgs.length) return;
      downloadBlob(`${safeFilename(convData.title)}.html`, formatHtmlExport(convData, msgs), 'text/html;charset=utf-8');
      flashButton(dlHtml, t('ai_flash_saved'));
    });
    const refreshBtn = makeBtn('↻', '', t('ai_help_refresh_title'), t('ai_help_refresh_body'), () => loadCurrentChat());

    btnGroup.onmouseleave = () => defaultHelpText();
    btnGroup.append(copyMd, dlMd, dlTxt, dlJson, dlHtml, refreshBtn);
    controlsBar.append(search, userChk, asstChk, thinkChk, fmChk, btnGroup);

    renderCurrentMessages();
  }

  // Draws the message cards, or an explanation of why there are none.
  function renderCurrentMessages() {
    if (activeTab !== 'current') return;
    bodyArea.replaceChildren();
    if (isLoadingCurrent) {
      setHelp(t('ai_loading_title'), t('ai_loading_help'));
      bodyArea.appendChild(el('div', 'ai-ce-empty', t('ai_loading_body')));
      return;
    }
    if (!convData) return;

    badgeEl.textContent = convData.platform.name;
    badgeEl.style.background = convData.platform.color;
    titleEl.textContent = convData.title;
    defaultHelpText();

    const filtered = getFilteredMessages();
    if (!convData.messages.length) {
      bodyArea.appendChild(
        el('div', 'ai-ce-empty', t('ai_empty_no_messages'))
      );
      return;
    }
    if (!filtered.length) {
      bodyArea.appendChild(el('div', 'ai-ce-empty', t('ai_empty_no_match')));
      return;
    }

    const list = el('div', 'ai-ce-list');
    const frag = document.createDocumentFragment();
    for (const m of filtered) {
      const box = el('div', `ai-ce-msg ${m.role}`);
      const head = el('div', 'ai-ce-msg-head');
      head.appendChild(el('span', 'ai-ce-role', `#${m.index} · ${m.role === 'user' ? t('ai_role_user') : convData.platform.name}`));
      const copyOne = el('button', 'ai-ce-msg-copy', t('ai_msg_copy'));
      copyOne.type = 'button';
      copyOne.onclick = async () => {
        const ok = await copyToClipboard(m.markdown);
        copyOne.textContent = ok ? t('ai_flash_copied') : t('ai_flash_failed');
        setTimeout(() => { copyOne.textContent = t('ai_msg_copy'); }, 1100);
      };
      head.appendChild(copyOne);
      box.append(head, el('div', 'ai-ce-msg-text', m.markdown));
      frag.appendChild(box);
    }
    list.appendChild(frag);
    bodyArea.appendChild(list);
  }

  // ---------- Tab 2: All Chats (Search & Batch Export in 1 Tab!) ----------
  // Infers a Project / Gem / Notebook label from a sidebar link's URL or nearest section heading.
  function detectSidebarGroup(linkEl, href, platformId) {
    if (platformId === 'gemini') {
      const gemMatch = href.match(/\/gem\/([^/?#]+)/i);
      if (gemMatch) {
        return `Gem (${decodeURIComponent(gemMatch[1]).slice(0, 12)})`;
      }
      const nbMatch = href.match(/\/notebook\/([^/?#]+)/i);
      if (nbMatch) {
        return `Notebook (${decodeURIComponent(nbMatch[1]).slice(0, 12)})`;
      }
    }
    const projMatch = href.match(/\/(?:g\/g-p-[a-f0-9]+-([^/]+)|projects?\/([^/?#]+))/i);
    if (projMatch) {
      const raw = projMatch[1] || projMatch[2] || '';
      if (raw) return decodeURIComponent(raw).replace(/-/g, ' ').slice(0, 32);
    }
    // Check nearest ancestor section heading inside the sidebar (Gems, Notebooks, Folders, Projects)
    const section = linkEl.closest('section, [role="region"], mat-expansion-panel, .gems-list, .conversation-items-container');
    if (section) {
      const heading = section.querySelector('h2, h3, [role="heading"], .title, .section-header, mat-panel-title');
      const hTxt = (heading && heading.textContent || '').trim();
      if (hTxt && hTxt.length >= 2 && hTxt.length <= 40 && !/^(recent|recentes|chats|conversas)$/i.test(hTxt)) {
        return hTxt;
      }
    }
    return 'General';
  }

  // Fills the 'All Chats' tab: by API on ChatGPT and Claude, by scanning sidebar links elsewhere.
  async function loadAllChatsList(append = false) {
    const platform = detectPlatform();
    if (!platform.supportsBatchApi) {
      // Fallback: collect visible sidebar chat links for Gemini / Grok / Perplexity
      const seen = new Set();
      const found = [];
      const selector = platform.id === 'gemini'
        ? 'nav a[href], aside a[href], bard-sidenav a[href], conversations-list a[href], mat-nav-list a[href], a[href*="/app/"], a[href*="/gem/"], a[href*="/notebook/"]'
        : 'nav a[href], aside a[href]';
      document.querySelectorAll(selector).forEach((a) => {
        const href = a.getAttribute('href') || '';
        if (!/(\/app\/|\/gem\/|\/notebook\/|\/chat\/|\/search\/|\/c\/|\/i\/grok)/i.test(href)) return;
        let full = href;
        try { full = new URL(href, location.origin).href; } catch (_) {
          full = href.startsWith('http') ? href : `${location.origin}${href}`;
        }
        if (seen.has(full)) return;
        const label = (a.getAttribute('aria-label') || a.textContent || '').replace(/\s+/g, ' ').trim();
        if (label.length < 2) return;
        seen.add(full);
        const project = detectSidebarGroup(a, href, platform.id);
        found.push({
          id: full,
          title: label.slice(0, 90),
          project,
          updated: t('ai_sidebar'),
          url: full,
          sidebarOnly: true,
        });
      });
      allChats = found;
      batchStatus = found.length
        ? t('ai_batch_sidebar_loaded', found.length, platform.name)
        : t('ai_batch_unsupported');
      renderAllTab();
      return;
    }

    isLoadingChats = true;
    batchStatus = t('ai_batch_loading', platform.name);
    renderAllChatsList();

    try {
      if (platform.id === 'chatgpt') {
        if (!append) chatgptOffset = 0;
        const batch = await listChatGptConversations(chatgptOffset, 50);
        if (append) {
          const existing = new Set(allChats.map((c) => c.id));
          for (const it of batch) {
            if (!existing.has(it.id)) allChats.push(it);
          }
        } else {
          allChats = batch;
        }
        chatgptOffset += 50;
      } else if (platform.id === 'claude') {
        allChats = await listClaudeConversations();
      }
      batchStatus = allChats.length
        ? t('ai_batch_loaded', allChats.length)
        : t('ai_batch_none', platform.name);
    } catch (_) {
      batchStatus = t('ai_batch_load_failed', platform.name);
    } finally {
      isLoadingChats = false;
      renderAllTab();
    }
  }

  // Chat list after the project filter and the search box.
  function getFilteredChats() {
    const q = normalizeSearch(batchSearch.trim());
    return allChats.filter((c) => {
      if (selectedProject !== 'ALL' && (c.project || 'General') !== selectedProject) return false;
      if (q && !(normalizeSearch(c.title).includes(q) || normalizeSearch(c.project || '').includes(q))) return false;
      return true;
    });
  }

  // Selects the N newest chats; on ChatGPT it pages in more history first if you asked for more than is loaded.
  async function selectLatestN(n) {
    const platform = detectPlatform();
    const target = Math.max(1, parseInt(n, 10) || 20);
    // On ChatGPT, auto-load more pages if user requested more chats than loaded so far
    if (platform.id === 'chatgpt' && selectedProject === 'ALL' && !batchSearch.trim()) {
      let guard = 0;
      while (allChats.length < target && guard < 6) {
        const before = allChats.length;
        await loadAllChatsList(true);
        if (allChats.length === before) break;
        guard++;
      }
    }
    selectedChatIds.clear();
    const matching = getFilteredChats().filter((c) => !c.sidebarOnly);
    matching.slice(0, target).forEach((c) => selectedChatIds.add(c.id));
    batchStatus = t('ai_batch_selected_latest', Math.min(target, matching.length));
    renderAllTab();
  }

  // Fetches one chat for the batch, retrying rate limits, server errors and an expired ChatGPT token.
  // Fetches one chat for a batch, retrying rate limits, server errors and an expired ChatGPT token, and giving up quietly when Stop is pressed.
  async function fetchBatchChat(platform, id) {
    let tokenRetried = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return platform.id === 'chatgpt'
          ? await fetchChatGptConversation(id, includeThinking)
          : await fetchClaudeConversation(id, includeThinking);
      } catch (err) {
        const status = err && err.status;
        if (status === 401 && platform.id === 'chatgpt' && !tokenRetried) {
          tokenRetried = true;
          chatgptAccessToken = null;
          continue;
        }
        if ((status === 429 || status >= 500) && attempt < 2 && !batchStopRequested) {
          await sleep(1500 * (attempt + 1));
          if (batchStopRequested) throw Object.assign(new Error('stopped'), { stopped: true });
          continue;
        }
        throw err;
      }
    }
  }

  // One line that tells the truth: how many were exported, which failed, how many were empty.
  function batchSummary(done, attempted, failed, empty) {
    let text = t('ai_batch_summary_done', done, attempted);
    if (failed.length) {
      const shown = failed.slice(0, 5).map((t) => `"${String(t).slice(0, 40)}"`).join(', ');
      text += t('ai_batch_summary_failed', failed.length, shown + (failed.length > 5 ? ', ...' : ''));
    }
    if (empty.length) text += t('ai_batch_summary_empty', empty.length);
    return text;
  }

  // Fetches the checked chats one by one (with a short pause), then bundles them into one MD, TXT or JSON file.
  async function runBatchExport(fmt) {
    if (isBatchExporting) return;
    const platform = detectPlatform();
    const chosen = allChats.filter((c) => selectedChatIds.has(c.id) && !c.sidebarOnly);
    if (!chosen.length) return;

    isBatchExporting = true;
    batchStopRequested = false;
    const exported = [];
    const failed = [];
    const empty = [];
    let attempted = 0;

    try {
      for (let i = 0; i < chosen.length; i++) {
        if (batchStopRequested) break;
        const item = chosen[i];
        attempted++;
        batchStatus = t('ai_batch_fetching', i + 1, chosen.length, item.title.slice(0, 42));
        defaultHelpText();
        try {
          const conv = await fetchBatchChat(platform, item.id);
          if (conv && conv.messages && conv.messages.length > 0) {
            exported.push({ ...conv, project: item.project || 'General', platform: platform.name, exportedAt: new Date().toISOString() });
          } else {
            empty.push(item.title);
          }
        } catch (err) {
          if (err && err.stopped) {
            attempted--;
            break;
          }
          failed.push(item.title);
        }
        if (i + 1 < chosen.length) await sleep(420);
      }

      if (!exported.length) {
        batchStatus = `${t('ai_batch_none_fetched')} ${batchSummary(0, attempted, failed, empty)}`;
        return;
      }

      const stamp = new Date().toISOString().slice(0, 10);
      if (fmt === 'json') {
        downloadBlob(
          `${platform.id}-batch-${exported.length}-chats-${stamp}.json`,
          JSON.stringify(exported, null, 2),
          'application/json;charset=utf-8'
        );
      } else if (fmt === 'txt') {
        const txt = exported
          .map((c, idx) => {
            const head = `=== [${idx + 1}/${exported.length}] ${c.title} (${c.platform}) ===\nURL: ${c.url}\n`;
            const body = c.messages.map((m) => `[${m.role.toUpperCase()}]\n${m.plain}`).join('\n\n---\n\n');
            return `${head}\n${body}`;
          })
          .join('\n\n============================================================\n\n');
        downloadBlob(`${platform.id}-batch-${exported.length}-chats-${stamp}.txt`, txt, 'text/plain;charset=utf-8');
      } else {
        const md = [
          `# ${platform.name} Batch Export (${exported.length} conversations)`,
          '',
          `- **Exported:** ${stamp}`,
          '',
          '---',
          '',
          ...exported.map((c, idx) => {
            const msgsMd = c.messages
              .map((m) => `### ${m.role === 'user' ? 'User' : c.platform}\n\n${m.markdown}`)
              .join('\n\n');
            return `## ${idx + 1}. ${c.title}\n\n- **Source:** ${c.url}\n- **Messages:** ${c.messages.length}\n\n${msgsMd}\n\n---`;
          }),
        ].join('\n\n');
        downloadBlob(`${platform.id}-batch-${exported.length}-chats-${stamp}.md`, md, 'text/markdown;charset=utf-8');
      }

      batchStatus = `${batchSummary(exported.length, attempted, failed, empty)} (.${fmt})`;
    } finally {
      isBatchExporting = false;
      batchStopRequested = false;
      renderAllTab();
    }
  }

  // Toolbar of the 'All Chats' tab: search, project filter, Latest N, selection and export buttons.
  function renderAllTab() {
    controlsBar.replaceChildren();
    const platform = detectPlatform();

    const search = el('input', 'ai-ce-search');
    search.type = 'search';
    search.value = batchSearch;
    search.placeholder = t('ai_search_chats', platform.name);
    search.oninput = () => {
      batchSearch = search.value;
      renderAllChatsList();
    };

    // Project / Gem / Notebook folder filter dropdown
    const projects = Array.from(new Set(allChats.map((c) => c.project || 'General'))).sort();
    let projSelect = null;
    if (projects.length > 1 || (platform.id === 'gemini' && allChats.length > 0)) {
      projSelect = el('select', 'ai-ce-select');
      projSelect.title = t('ai_filter_project_tip');
      const optAll = el('option', '', t('ai_all_projects', allChats.length));
      optAll.value = 'ALL';
      projSelect.appendChild(optAll);
      for (const p of projects) {
        const cnt = allChats.filter((c) => (c.project || 'General') === p).length;
        const opt = el('option', '', `${p === 'General' ? t('ai_project_general') : p} (${cnt})`);
        opt.value = p;
        if (p === selectedProject) opt.selected = true;
        projSelect.appendChild(opt);
      }
      projSelect.onchange = () => {
        selectedProject = projSelect.value;
        renderAllChatsList();
      };
    }

    const thinkLbl = el('label', 'ai-ce-check');
    const thinkCb = document.createElement('input');
    thinkCb.type = 'checkbox';
    thinkCb.checked = includeThinking;
    thinkCb.onchange = () => {
      includeThinking = thinkCb.checked;
      writePref(STORAGE_KEYS.includeThinking, includeThinking);
    };
    thinkLbl.title = t('ai_batch_thinking_tip');
    thinkLbl.append(thinkCb, document.createTextNode(t('ai_chk_thinking')));

    const btnGroup = el('div', 'ai-ce-btn-group');
    const makeBtn = (label, cls, helpTitle, helpBody, onClick, disabled = false) => {
      const b = el('button', 'ai-ce-btn' + (cls ? ' ' + cls : ''), label);
      b.type = 'button';
      b.disabled = disabled;
      b.title = helpBody;
      b.onmouseenter = () => setHelp(helpTitle, helpBody);
      b.onfocus = () => setHelp(helpTitle, helpBody);
      b.onclick = onClick;
      return b;
    };

    // Latest N custom selector
    const latestWrap = el('label', 'ai-ce-num-wrap');
    latestWrap.title = t('ai_latest_tip');
    latestWrap.appendChild(document.createTextNode(t('ai_latest_label')));
    const latestInput = el('input', 'ai-ce-num-input');
    latestInput.type = 'number';
    latestInput.min = '1';
    latestInput.max = '500';
    latestInput.value = String(latestCount);
    latestInput.oninput = () => {
      const v = parseInt(latestInput.value, 10);
      if (Number.isFinite(v) && v > 0) latestCount = v;
    };
    latestWrap.appendChild(latestInput);

    const pickLatestBtn = makeBtn(t('ai_pick'), '', t('ai_pick_title'), t('ai_pick_body'), () => selectLatestN(latestCount), !platform.supportsBatchApi || isBatchExporting);

    const selAllBtn = makeBtn(t('ai_all'), '', t('ai_all_title'), t('ai_all_body'), () => {
      getFilteredChats().forEach((c) => { if (!c.sidebarOnly) selectedChatIds.add(c.id); });
      renderAllTab();
    }, !platform.supportsBatchApi || isBatchExporting);

    const selNoneBtn = makeBtn(t('ai_none'), '', t('ai_none_title'), t('ai_none_body'), () => {
      selectedChatIds.clear();
      renderAllTab();
    }, selectedChatIds.size === 0 || isBatchExporting);

    const nSel = selectedChatIds.size;
    const expMdBtn = makeBtn(t('ai_export_md', nSel), 'ai-ce-btn-primary', t('ai_bmd_title'), t('ai_bmd_body'), () => runBatchExport('md'), nSel === 0 || isBatchExporting);
    const expJsonBtn = makeBtn('JSON', '', t('ai_bjson_title'), t('ai_bjson_body'), () => runBatchExport('json'), nSel === 0 || isBatchExporting);
    const expTxtBtn = makeBtn('TXT', '', t('ai_btxt_title'), t('ai_btxt_body'), () => runBatchExport('txt'), nSel === 0 || isBatchExporting);

    btnGroup.onmouseleave = () => defaultHelpText();
    btnGroup.append(latestWrap, pickLatestBtn, selAllBtn, selNoneBtn, expMdBtn, expJsonBtn, expTxtBtn);

    if (isBatchExporting) {
      const stopBtn = el('button', 'ai-ce-btn ai-ce-btn-danger', t('ai_stop'));
      stopBtn.type = 'button';
      stopBtn.onclick = () => { batchStopRequested = true; };
      btnGroup.appendChild(stopBtn);
    } else if (platform.id === 'chatgpt') {
      const moreBtn = makeBtn('+50', '', t('ai_more_title'), t('ai_more_body'), () => loadAllChatsList(true));
      btnGroup.appendChild(moreBtn);
    } else if (!platform.supportsBatchApi) {
      const rescanBtn = makeBtn(t('ai_rescan_sidebar'), '', t('ai_rescan_sidebar_tip'), t('ai_rescan_sidebar_tip'), () => loadAllChatsList(false));
      btnGroup.appendChild(rescanBtn);
    }

    if (projSelect) controlsBar.append(search, projSelect, thinkLbl, btnGroup);
    else controlsBar.append(search, thinkLbl, btnGroup);
    renderAllChatsList();
  }

  // Draws the clickable chat rows.
  function renderAllChatsList() {
    if (activeTab !== 'all') return;
    bodyArea.replaceChildren();
    defaultHelpText();

    if (isLoadingChats && allChats.length === 0) {
      bodyArea.appendChild(el('div', 'ai-ce-empty', t('ai_list_loading')));
      return;
    }

    const filtered = getFilteredChats();
    if (!filtered.length) {
      bodyArea.appendChild(el('div', 'ai-ce-empty', batchSearch ? t('ai_list_nomatch', batchSearch) : t('ai_list_empty')));
      return;
    }

    const list = el('div', 'ai-ce-list');
    const frag = document.createDocumentFragment();
    for (const c of filtered) {
      const isChecked = selectedChatIds.has(c.id);
      const row = el('div', 'ai-ce-chat-row' + (isChecked ? ' checked' : ''));

      if (!c.sidebarOnly) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = isChecked;
        cb.onclick = (e) => e.stopPropagation();
        cb.onchange = () => {
          if (cb.checked) selectedChatIds.add(c.id);
          else selectedChatIds.delete(c.id);
          renderAllTab();
        };
        row.appendChild(cb);
        row.onclick = () => {
          if (selectedChatIds.has(c.id)) selectedChatIds.delete(c.id);
          else selectedChatIds.add(c.id);
          renderAllTab();
        };
      } else {
        row.onclick = () => { window.open(c.url, '_blank', 'noopener,noreferrer'); };
      }

      row.appendChild(el('div', 'ai-ce-chat-title', c.title));
      if (c.project && c.project !== 'General') {
        row.appendChild(el('span', 'ai-ce-proj-tag', c.project));
      }
      if (c.updated) row.appendChild(el('span', 'ai-ce-chat-date', c.updated));

      const openA = el('a', 'ai-ce-chat-open', t('ai_open'));
      openA.href = c.url;
      openA.onclick = (e) => e.stopPropagation();
      row.appendChild(openA);
      frag.appendChild(row);
    }
    list.appendChild(frag);
    bodyArea.appendChild(list);
  }

  // Switches tabs. 'All' loads its list the first time it is opened.
  function switchTab(tab) {
    activeTab = tab;
    tabCurrentBtn.classList.toggle('active', tab === 'current');
    tabAllBtn.classList.toggle('active', tab === 'all');
    if (tab === 'current') {
      renderCurrentTab();
    } else {
      renderAllTab();
      if (allChats.length === 0 && !isLoadingChats) {
        loadAllChatsList(false);
      }
    }
  }

  // Re-reads the open conversation and redraws (never lets an exception hang the loading state).
  async function loadCurrentChat() {
    isLoadingCurrent = true;
    renderCurrentMessages();
    try {
      convData = await extractCurrentConversation();
    } catch (err) {
      const platform = detectPlatform();
      convData = {
        platform,
        title: document.title || `${platform.name} Conversation`,
        url: location.href,
        exportedAt: new Date().toISOString(),
        messages: [],
      };
      setHelp(t('ai_err_extract_title'), (err && err.message) ? err.message : t('ai_err_extract_body'));
    } finally {
      isLoadingCurrent = false;
      renderCurrentMessages();
    }
  }

  // Creates the dialog once and keeps it hidden until needed.
  function buildModal() {
    if (backdrop) return;
    backdrop = el('div');
    backdrop.id = 'ai-ce-backdrop';
    backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };

    const modal = el('div');
    modal.id = 'ai-ce-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    const header = el('div', 'ai-ce-header');
    const headLeft = el('div', 'ai-ce-head-left');
    const platform = detectPlatform();
    badgeEl = el('span', 'ai-ce-badge', platform.name);
    badgeEl.style.background = platform.color;
    titleEl = el('h2', 'ai-ce-title', 'AI Chat Exporter');
    headLeft.append(badgeEl, titleEl);

    const tabs = el('div', 'ai-ce-tabs');
    tabCurrentBtn = el('button', 'ai-ce-tab active', t('ai_tab_current'));
    tabCurrentBtn.type = 'button';
    tabCurrentBtn.onclick = () => {
      switchTab('current');
      if (!isLoadingCurrent && (!convData || convData.url !== location.href)) loadCurrentChat();
    };

    tabAllBtn = el('button', 'ai-ce-tab ai-ce-tab-batch', t('ai_tab_all'));
    tabAllBtn.type = 'button';
    tabAllBtn.title = t('ai_tab_all_tip');
    tabAllBtn.onclick = () => switchTab('all');
    tabs.append(tabCurrentBtn, tabAllBtn);

    const closeBtn = el('button', 'ai-ce-close', '✕');
    closeBtn.type = 'button';
    closeBtn.onclick = () => closeModal();

    header.append(headLeft, tabs, closeBtn);

    controlsBar = el('div', 'ai-ce-bar');
    helpStrip = el('div', 'ai-ce-help-strip');
    bodyArea = el('div', 'ai-ce-body');
    footerArea = el('div', 'ai-ce-footer');

    modal.append(header, controlsBar, helpStrip, bodyArea, footerArea);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && backdrop.classList.contains('ai-ce-open')) closeModal();
    });

    renderFooter();
  }

  // Shows the dialog on the requested tab.
  function openModal(initialTab = 'current') {
    buildModal();
    backdrop.classList.add('ai-ce-open');
    switchTab(initialTab);
    if (initialTab === 'current') {
      loadCurrentChat();
    }
  }

  // Hides the dialog (the Escape key does the same).
  function closeModal() {
    if (backdrop) backdrop.classList.remove('ai-ce-open');
  }

  // ---------- Native Placement (ChatGPT Top-Right, Claude Top-Right + Left Sidebar!) ----------
  // Looks for the site's own Share button near the top right, so ours can sit politely beside it. Matches English and Portuguese labels.
  function findShareButton() {
    const direct = document.querySelector('button[data-testid="share-chat-button"], #conversation-header-actions button[data-testid*="share" i]');
    if (direct && direct.getBoundingClientRect().width > 0) return direct;

    const candidates = Array.from(document.querySelectorAll('header button, [role="banner"] button, #conversation-header-actions button, main button'));
    for (const b of candidates) {
      const rect = b.getBoundingClientRect();
      // Must be in top 90px and right half of viewport
      if (rect.width === 0 || rect.top > 90 || rect.left < window.innerWidth * 0.4) continue;
      const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '') + ' ' + (b.getAttribute('data-testid') || '')).toLowerCase();
      if (/share|compartilhar/.test(label)) {
        return b;
      }
    }
    return null;
  }

  // Puts the Export button next to Share. Returns true when it is in place, which also hides the floating pill.
  function mountHeaderExportButton() {
    const existing = document.getElementById('ai-ce-header-btn');
    if (existing && existing.isConnected) {
      const er = existing.getBoundingClientRect();
      if (er.width > 0 && er.height > 0 && er.top >= 0 && er.top < 110) return true;
    }
    const platform = detectPlatform();
    let anchorParent = null;
    let insertBeforeNode = null;

    const shareBtn = findShareButton();
    if (platform.id === 'chatgpt') {
      const actionsBar = document.getElementById('conversation-header-actions');
      if (actionsBar) {
        anchorParent = actionsBar;
        if (shareBtn && shareBtn.parentElement === actionsBar) insertBeforeNode = shareBtn;
        else if (actionsBar.firstElementChild) insertBeforeNode = actionsBar.firstElementChild;
      }
    }
    if (!anchorParent && shareBtn && shareBtn.parentElement) {
      anchorParent = shareBtn.parentElement;
      insertBeforeNode = shareBtn;
    } else if (!anchorParent && platform.id === 'chatgpt') {
      const hdr = document.querySelector('main header, header#page-header, [data-testid="page-header"]');
      if (hdr && hdr.lastElementChild) anchorParent = hdr.lastElementChild;
    } else if (!anchorParent && platform.id === 'gemini') {
      const topBar = document.querySelector('header .right-section, top-bar-actions');
      if (topBar) anchorParent = topBar;
    }

    // For Claude: NEVER fall back to left-side header logo — only mount next to top-right Share!
    if (!anchorParent) return false;

    let btn = document.getElementById('ai-ce-header-btn');
    if (!btn) {
      btn = el('button', 'ai-ce-header-btn');
      btn.id = 'ai-ce-header-btn';
      btn.type = 'button';
      btn.title = t('ai_header_btn_tip');
      btn.append(el('span', 'ai-ce-header-dot'), el('span', '', t('ai_export_chat')));
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          openModal('current');
        } catch (err) {
          console.error('[AI Chat Exporter] Failed to open modal:', err);
        }
      }, true);
    }
    if (btn.parentElement !== anchorParent) {
      if (insertBeforeNode && insertBeforeNode.parentElement === anchorParent) {
        anchorParent.insertBefore(btn, insertBeforeNode);
      } else {
        anchorParent.appendChild(btn);
      }
    }
    return true;
  }

  // Claude only: adds an 'Export All Chats' entry under a known sidebar link.
  function mountClaudeSidebarButton() {
    if (detectPlatform().id !== 'claude') return false;
    if (document.getElementById('ai-ce-sidebar-btn')) return true;
    const navLinks = Array.from(document.querySelectorAll('nav a, nav button, aside a, aside button'));
    const anchor = navLinks.find((n) => /\b(plugins|explorar|explore|projects|projetos)\b/i.test((n.textContent || '').trim()));
    if (!anchor || !anchor.parentElement) return false;
    const container = anchor.closest('ul, nav, div');
    if (!container) return false;

    const sbtn = el('button', 'ai-ce-sidebar-btn');
    sbtn.id = 'ai-ce-sidebar-btn';
    sbtn.type = 'button';
    sbtn.append(el('span', 'ai-ce-header-dot'), el('span', '', t('ai_export_all_chats')));
    sbtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openModal('all');
    };
    anchor.parentElement.insertAdjacentElement('afterend', sbtn);
    return true;
  }

  // Adds 'Export Chat' to the site's chat menus, except menus opened from the sidebar list (those belong to a different chat).
  function injectIntoOpenContextMenus() {
    document.querySelectorAll('[role="menu"]').forEach((menu) => {
      if (menu.querySelector('.ai-ce-menu-item')) return;
      // Menus opened from the sidebar chat list belong to another chat, not the open one
      const triggerId = menu.getAttribute('aria-labelledby');
      const trigger = triggerId ? document.getElementById(triggerId) : null;
      if (trigger && trigger.closest('nav, aside')) return;
      const rows = Array.from(menu.querySelectorAll('[role="menuitem"]'));
      const looksRight = rows.length
        ? rows.some((r) => /\b(share|rename|archive|delete|pin|compartilhar|renomear|arquivar|excluir|fixar)\b/i.test(r.textContent || ''))
        : /(share|rename|archive|delete|pin|compartilhar|renomear|arquivar|excluir|fixar)/i.test(menu.textContent || '');
      if (!looksRight) return;
      const item = el('button', 'ai-ce-menu-item');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.append(el('span', '', t('ai_export_chat')), el('span', 'ai-ce-menu-tag', 'MD · TXT · HTML'));
      item.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        setTimeout(() => openModal('current'), 30);
      };
      menu.appendChild(item);
    });
  }

  // Single-page apps rebuild their header whenever they feel like it, so we keep checking where our buttons are.
  function syncPlacement() {
    if (document.hidden) return;
    const headerOk = mountHeaderExportButton();
    const sidebarOk = mountClaudeSidebarButton();
    if (launcher) {
      launcher.classList.toggle('ai-ce-visible', !headerOk && !sidebarOk);
    }
  }

  // Lets the toolbar popup ask this page to open the dialog.
  function registerToolbarListener() {
    const api = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);
    if (!api || !api.runtime || !api.runtime.onMessage) return;
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SAUDALABS_AI_OPEN') return undefined;
      openModal('current');
      sendResponse({ opened: true });
      return false;
    });
  }

  // Start-up: styles, floating pill, listeners, and the periodic placement check (skipped while the tab is hidden).
  function init() {
    injectStyles();
    launcher = el('div');
    launcher.id = 'ai-ce-launcher';
    document.body.appendChild(launcher);
    renderLauncher();
    registerToolbarListener();
    syncPlacement();

    // A chat that is being written changes the page hundreds of times per second. Looking for
    // menus eight times per second is plenty: nobody opens them faster than that. Please do not try.
    let menuCheck = 0;
    const obs = new MutationObserver(() => {
      if (menuCheck) return;
      menuCheck = setTimeout(() => {
        menuCheck = 0;
        injectIntoOpenContextMenus();
      }, 120);
    });
    obs.observe(document.body, { childList: true, subtree: true });
    setInterval(syncPlacement, 1400);
  }

  // Run now if the page is ready, or as soon as it is.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  // If you are reading this, you made it to the end of the file. Take a bow: most people stop at the CSS.
})();
