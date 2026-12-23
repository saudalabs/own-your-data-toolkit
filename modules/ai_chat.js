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
    yamlFrontmatter: 'ai_ce_yaml_on',
    btnOff: 'ai_ce_btn_off',
    includeThinking: 'ai_ce_include_thinking',
  };

  // Firefox quirk: a content script's plain fetch carries the extension's origin; content.fetch borrows the page's.
  const pageFetch = (typeof content !== 'undefined' && content.fetch)
    ? content.fetch.bind(content)
    : (url, opts = {}) => fetch(url, { credentials: 'include', ...opts });

  // Translation helper: looks the text up in _locales, falling back to the key itself.
  // Everything the user can read goes through t(), so the same code speaks English and Brazilian Portuguese.

  function t(key, ...values) {
    try {
      const msg = globalThis.SAUDALABS_I18N.getMessage(key, values.map(String));
      if (msg) return msg;
    } catch (_) {}
    return key;
  }

  // Browser UI language, used for dates and number grouping.
  function uiLocale() {
    try {
      return globalThis.SAUDALABS_I18N.getUILanguage() || 'en-US';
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

  // Raw timestamp (seconds, ms or ISO string) to ISO 8601, or null.
  function toIso(val) {
    if (!val) return null;
    const d = typeof val === 'number' ? new Date(val > 1e12 ? val : val * 1000) : new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // A code fence longer than any backtick run inside the text, so content can never break out of it.
  function fenceFor(text) {
    const runs = String(text || '').match(/`+/g) || [];
    const n = Math.max(2, ...runs.map((r) => r.length)) + 1;
    return '`'.repeat(n);
  }
  function fenced(text, lang = '') {
    const f = fenceFor(text);
    return `${f}${lang}\n${text}\n${f}`;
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

  // Store UTF-8 files locally, without external scripts.
  // PDF 1.4. Standard fonts for Latin text; render unsupported runs with local fonts.
  function chatPdf(chats) {
    const objects=['','<< /Type /Catalog /Pages 2 0 R >>','',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'];
    const pages=[], add=s=>objects.push(s)-1;
    let ops='',y=0,images=[];
    const cp='€\u0000‚ƒ„…†‡ˆ‰Š‹Œ\u0000Ž\u0000\u0000‘’“”•–—˜™š›œ\u0000žŸ';
    const ctx=typeof document!=='undefined' ? document.createElement('canvas').getContext('2d') : null;
    // Separate canvas for rasterised lines, so resizing it never resets the font used by measure().
    const ictx=typeof document!=='undefined' ? document.createElement('canvas').getContext('2d') : null;
    function draw(txt,x,top,size,bold=false,color='0.12 0.15 0.23') {
      let hex='';
      for(const c of txt){
        let n=c.codePointAt(0);
        if(n>255 || (n>=128 && n<160)){
          const ix=cp.indexOf(c);
          if(ix<0 && ctx && ictx){
            const canvas=ictx.canvas;
            canvas.width=1530;canvas.height=Math.ceil(size*4.6);
            ictx.fillStyle='#fff';ictx.fillRect(0,0,canvas.width,canvas.height);
            ictx.fillStyle='#1f2937';ictx.font=(bold?'bold ':'')+size*3+'px Arial';
            ictx.fillText(txt,0,size*3.35,1510);
            const bytes=atob(canvas.toDataURL('image/jpeg',0.93).split(',')[1]);
            const ref=add('<< /Type /XObject /Subtype /Image /Width 1530 /Height '+canvas.height+' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length '+bytes.length+' >>\nstream\n'+bytes+'\nendstream');
            images.push('/I'+ref+' '+ref+' 0 R');
            ops+='q 510 0 0 '+canvas.height/3+' '+x+' '+(top-size*0.4)+' cm /I'+ref+' Do Q\n';return;
          }
          n=ix<0?63:ix+128;
        }
        hex+=n.toString(16).padStart(2,'0');
      }
      ops+='BT /F'+(bold?2:1)+' '+size+' Tf '+color+' rg '+x+' '+top+' Td <'+hex+'> Tj ET\n';
    }
    function finish(){
      if(!ops)return;
      draw(String(pages.length+1),530,28,9);
      const body=add('<< /Length '+ops.length+' >>\nstream\n'+ops+'endstream');
      pages.push(add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << '+images.join(' ')+' >> >> /Contents '+body+' 0 R >>'));
      ops='';images=[];
    }
    function page(){
      finish();y=768;
      draw('SaudaLabs    /    AI Chat Exporter',44,803,10,true,'0.3 0.26 0.78');
      ops+='0.86 0.88 0.95 RG 44 790 m 551 790 l S\n';
    }
    function block(text,size,bold=false,color) {
      const step=Math.ceil(size*1.55);
      const out=line=>{if(y<50)page();draw(line,44,y,size,bold,color);y-=step;};
      for(const para of String(text||'').normalize('NFC').replace(/\r/g,'').replace(/\t/g,'    ').split('\n')) {
        let line='',width=0;
        if(ctx)ctx.font=(bold?'bold ':'')+size+'px Arial';
        const measure=w=>ctx?ctx.measureText(w).width:w.length*size*0.75;
        for(const word of para.match(/\S+| +/g)||[]) {
          const n=measure(word);
          if(width+n>495 && line){out(line);line='';width=0;if(!word.trim())continue;}
          if(n>495){
            for(const ch of word){const w=measure(ch);if(width+w>495){out(line);line='';width=0;}line+=ch;width+=w;}
          }else{line+=word;width+=n;}
        }
        out(line);
      }
    }
    for(const c of chats) {
      page();block(c.title,16,true);block(c.url,8,false,'0.3 0.36 0.46');y-=12;
      for(const m of c.messages){
        if(y<92)page();
        block(m.role==='user'?gemText('Você','You'):c.platform,10,true,'0.3 0.26 0.78');
        block(m.plain||m.markdown,10);y-=10;
      }
    }
    finish();objects[2]='<< /Type /Pages /Kids ['+pages.map(n=>n+' 0 R').join(' ')+'] /Count '+pages.length+' >>';
    const chunks=[],offsets=[];let length=0;
    function push(s){const bytes=new Uint8Array(s.length);for(let i=0;i<s.length;i++)bytes[i]=s.charCodeAt(i);chunks.push(bytes);length+=bytes.length;}
    push('%PDF-1.4\n%âãÏÓ\n');
    for(let i=1;i<objects.length;i++){offsets.push(length);push(i+' 0 obj\n'+objects[i]+'\nendobj\n');}
    const start=length;
    push('xref\n0 '+objects.length+'\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+objects.length+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n');
    const bytes=new Uint8Array(length);let cursor=0;
    for(const chunk of chunks){bytes.set(chunk,cursor);cursor+=chunk.length;}
    return bytes;
  }

  function chatArchive(chats,fmt,platform) {
    const enc=new TextEncoder(), parts=[], directory=[];
    let offset=0, size=0;
    const table=Array.from({length:256},(_,c)=>{
      for(let j=0;j<8;j++) c=c&1 ? (c>>>1)^0xedb88320 : c>>>1;
      return c;
    });
    const header=n=>new DataView(new ArrayBuffer(n));
    const now=new Date();
    chats.forEach((c,i)=>{
      let safe=[...String(c.title||'').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g,'_')].slice(0,80).join('').replace(/[. ]+$/,'').trim()||'chat';
      if(/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(safe)) safe='_'+safe;
      const name=enc.encode(String(i+1).padStart(4,'0')+' - '+safe+'.'+fmt);
      const single={...c,platform};
      const text=oneFile(single,c.messages,fmt);
      const data=fmt==='pdf'?text:enc.encode(text);
      let crc=-1;
      for(const b of data) crc=(crc>>>8)^table[(crc^b)&255];
      const local=header(30), central=header(46);
      local.setUint32(0,0x04034b50,true);
      local.setUint16(4,20,true);local.setUint16(6,0x800,true);
      local.setUint16(10,(now.getHours()<<11)|(now.getMinutes()<<5)|(now.getSeconds()>>1),true);
      local.setUint16(12,((now.getFullYear()-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate(),true);
      local.setUint32(14,~crc,true);
      local.setUint32(18,data.length,true);local.setUint32(22,data.length,true);
      local.setUint16(26,name.length,true);
      central.setUint32(0,0x02014b50,true);central.setUint16(4,20,true);
      new Uint8Array(central.buffer,6,26).set(new Uint8Array(local.buffer,4));
      central.setUint32(42,offset,true);
      parts.push(local,name,data);directory.push(central,name);
      offset+=30+name.length+data.length;size+=46+name.length;
    });
    if(chats.length>=65535 || offset+size>=0xffffffff) throw Error('ZIP64');
    const end=header(22);end.setUint32(0,0x06054b50,true);
    end.setUint16(8,chats.length,true);end.setUint16(10,chats.length,true);
    end.setUint32(12,size,true);end.setUint32(16,offset,true);
    return new Blob([...parts,...directory,end],{type:'application/zip'});
  }
  let lastBatchFile=null;
  function saveBatchFile(filename,content,type) {
    if(lastBatchFile) URL.revokeObjectURL(lastBatchFile.url);
    const blob=content instanceof Blob?content:new Blob([content],{type});
    lastBatchFile={filename,url:URL.createObjectURL(blob)};
    const a=document.createElement('a');
    a.href=lastBatchFile.url;a.download=filename;
    document.body.appendChild(a);a.click();a.remove();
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
  let claudeOrgList = [];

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
      // Tool calls (python code, web.run searches) are addressed to a tool, not to the user.
      if (role === 'assistant' && msg.recipient && msg.recipient !== 'all') continue;

      const content = msg.content || {};
      const ctype = content.content_type || '';
      let text = '';
      let plainText = null;

      if (ctype === 'thoughts' && Array.isArray(content.thoughts)) {
        if (!withThinking) continue;
        const thoughtTxt = content.thoughts
          .map((th) => [th.summary, th.content].filter(Boolean).join('\n'))
          .filter(Boolean)
          .join('\n\n')
          .trim();
        if (!thoughtTxt) continue;
        text = `<details><summary>Thinking</summary>\n\n${thoughtTxt}\n\n</details>`;
        plainText = `[THINKING]\n${thoughtTxt}\n[/THINKING]`;
      } else if (ctype === 'reasoning_recap') {
        if (!withThinking || !content.content) continue;
        text = `<details><summary>Thinking</summary>\n\n${String(content.content).trim()}\n\n</details>`;
        plainText = `[THINKING]\n${String(content.content).trim()}\n[/THINKING]`;
      } else if (Array.isArray(content.parts)) {
        text = content.parts
          .map((p) => {
            if (typeof p === 'string') return p;
            if (p && typeof p === 'object' && typeof p.text === 'string') return p.text;
            if (p && typeof p === 'object' && p.content_type === 'image_asset_pointer') return '[image]';
            return '';
          })
          .filter(Boolean)
          .join('\n\n')
          .trim();
      } else if (typeof content.text === 'string') {
        text = content.text.trim();
      }
      // Web-search citation markers live in the private-use area (U+E200..U+E201 wrappers).
      text = text.replace(/\ue200[^\ue201]*\ue201/g, '').replace(/[\ue200-\ue2ff]/g, '').trim();
      if (!text) continue;
      if (plainText === null) plainText = text;
      const time = toIso(msg.create_time);

      // Merge consecutive assistant messages if tool calls or thoughts split a single reply
      if (messages.length && messages[messages.length - 1].role === 'assistant' && role === 'assistant') {
        messages[messages.length - 1].markdown += '\n\n' + text;
        messages[messages.length - 1].plain += '\n\n' + plainText;
      } else {
        messages.push({ role, markdown: text, plain: plainText, time });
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
      created: toIso(data && data.create_time),
      updated: toIso(data && data.update_time),
      messages,
    };
  }

  // Collects chats from three places: the plain history, the Projects sidebar, and links visible on screen as a safety net.
  async function listChatGptConversations(offset = 0, limit = 50) {
    const token = await getChatGptToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const items = [];
    const seen = new Set();

    let pageSize=null, total=null;
    // 1. Standard conversations endpoint
    try {
      const res = await pageFetch(
        `${location.origin}/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`,
        { credentials: 'include', headers }
      );
      if (res.ok) {
        const data = await res.json();
        const list = (data && data.items) || [];
        if(Array.isArray(data?.items)) { pageSize=list.length; total=data.total; }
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

    items.pageSize=pageSize;
    items.total=total;
    return items;
  }

  // Claude scopes every request by organization, so we look up the first one once and remember it.
  async function getClaudeOrgId() {
    if (claudeOrgId) return claudeOrgId;
    try {
      const res = await pageFetch('https://claude.ai/api/organizations', { credentials: 'include' });
      if (!res.ok) return null;
      const orgs = await res.json();
      if (Array.isArray(orgs) && orgs.length > 0) {
        claudeOrgList = orgs.map((o) => o && o.uuid).filter(Boolean);
        let last = '';
        try { last = (document.cookie.match(/lastActiveOrg=([0-9a-f-]{36})/i) || [])[1] || ''; } catch (_) {}
        claudeOrgId = claudeOrgList.includes(last) ? last : claudeOrgList[0] || null;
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

  // Turns one Claude content block into {md, plain} parts. Artifacts are handled honestly:
  // create/rewrite carry the full content; update only carries an edit (old_str -> new_str), never the full file.
  function claudeArtifactParts(b) {
    const a = b && b.input;
    if (!a || typeof a !== 'object') return null;
    const label = a.title || a.id || 'artifact';
    const cmd = a.command || 'create';
    if ((cmd === 'create' || cmd === 'rewrite') && typeof a.content === 'string' && a.content) {
      const lang = a.language || '';
      return {
        md: `**Artifact: ${label}**${cmd === 'rewrite' ? ' (rewritten)' : ''}\n\n${fenced(a.content, lang)}`,
        plain: `[ARTIFACT ${label}${cmd === 'rewrite' ? ' (rewritten)' : ''}]\n${a.content}\n[/ARTIFACT]`,
      };
    }
    if (cmd === 'update' && (a.old_str != null || a.new_str != null)) {
      return {
        md: `**Artifact: ${label}** (partial edit, the full file is not in this export)\n\n- Replaced:\n\n${fenced(a.old_str || '')}\n\n- With:\n\n${fenced(a.new_str || '')}`,
        plain: `[ARTIFACT ${label} - partial edit]\nREPLACED:\n${a.old_str || ''}\nWITH:\n${a.new_str || ''}\n[/ARTIFACT]`,
      };
    }
    return null;
  }

  // Claude's API puts this sentence where a tool ran or a picture was. It is not part of the conversation.
  const stripClaudePlaceholders = (text) => String(text || '')
    .replace(/(?:```[^\n]*\n)?[ \t]*This block is not supported on your current device yet\.?[ \t]*(?:\n```)?/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Fetches one Claude conversation and flattens it into {role, markdown, plain} messages.
  // If the first organization answers 403/404 (chat lives in another org), the others are tried.
  async function fetchClaudeConversation(convId, withThinking = false) {
    const first = await getClaudeOrgId();
    if (!first) throw httpError(0);
    const orgs = [first, ...claudeOrgList.filter((o) => o !== first)];
    let data = null;
    let lastErr = null;
    for (const orgId of orgs) {
      const res = await pageFetch(
        `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(convId)}?tree=True&rendering_mode=messages`,
        { credentials: 'include' }
      );
      if (res.ok) {
        data = await res.json();
        claudeOrgId = orgId;
        break;
      }
      lastErr = httpError(res.status);
      if (res.status !== 403 && res.status !== 404) throw lastErr;
    }
    if (!data) throw lastErr || httpError(0);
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
            const tx = stripClaudePlaceholders(b.text);
            if (tx) {
              mdParts.push(tx);
              plainParts.push(tx);
            }
          } else if (b.type === 'tool_use' && b.name === 'artifacts') {
            const part = claudeArtifactParts(b);
            if (part) {
              mdParts.push(part.md);
              plainParts.push(part.plain);
            }
          }
        }
      }
      if (!mdParts.length && typeof m.text === 'string' && m.text.trim()) {
        const tx = stripClaudePlaceholders(m.text);
        if (tx) {
          mdParts.push(tx);
          plainParts.push(tx);
        }
      }
      // Pictures and files that were sent: the export names them, since their content stays in the chat
      const sent = new Map();
      for (const f of [].concat(m.files_v2 || [], m.files || [])) {
        if (!f || typeof f !== 'object') continue;
        const name = f.file_name || f.name || '';
        const isImage = /image/i.test(f.file_kind || '') || /\.(png|jpe?g|webp|gif|heic)$/i.test(name);
        sent.set(f.file_uuid || f.uuid || name, `[${isImage ? 'image' : 'file'}${name ? `: ${name}` : ''}]`);
      }
      if (sent.size) {
        mdParts.unshift([...sent.values()].join('\n'));
        plainParts.unshift([...sent.values()].join('\n'));
      }
      for (const att of Array.isArray(m.attachments) ? m.attachments : []) {
        if (att && typeof att.extracted_content === 'string' && att.extracted_content.trim()) {
          const name = att.file_name || 'attachment';
          mdParts.push(`**Attachment: ${name}**\n\n${fenced(att.extracted_content.trim())}`);
          plainParts.push(`[ATTACHMENT ${name}]\n${att.extracted_content.trim()}\n[/ATTACHMENT]`);
        }
      }
      if (!mdParts.length) continue;
      messages.push({ role, markdown: mdParts.join('\n\n'), plain: plainParts.join('\n\n'), time: toIso(m.created_at) });
    }

    return {
      id: convId,
      title: (data && data.name) || 'Claude Conversation',
      url: `https://claude.ai/chat/${convId}`,
      created: toIso(data && data.created_at),
      updated: toIso(data && data.updated_at),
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

  // Gemini uses custom elements (user-query, model-response) and may nest content in open shadow roots.
  const GEMINI_USER_SEL = 'user-query, user-query-content, .user-query-container, [data-test-id="user-query"], [data-test-id="user-query-content"], .user-query-bubble-with-background, .query-text, [data-is-user="true"]';
  const GEMINI_MODEL_SEL = 'model-response, response-container, .model-response-text, [data-test-id="model-response"], [data-test-id="model-response-text"], .response-container-content, message-content';
  const GEMINI_MODEL_BODY_SEL = 'message-content, .markdown-main-panel, .markdown, .model-response-text, structured-content-container, .response-container-content';
  const GEMINI_SUMMARY_SEL = 'model-thoughts, .thoughts-content, .thoughts-container, [data-test-id="thoughts-content"], [data-test-id="thinking-summary"]';
  const GEMINI_ALL_SEL = `${GEMINI_USER_SEL}, ${GEMINI_MODEL_SEL}`;

  function queryAllDeep(selector, root = document) {
    const light = Array.from(root.querySelectorAll(selector));
    if (light.length) return { nodes: light, deep: false };
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      if (node !== root && node.matches && node.matches(selector) && !seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
      const children = node.children || [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        visit(child);
        if (child.shadowRoot) visit(child.shadowRoot);
      }
      if (node.shadowRoot && node === root) visit(node.shadowRoot);
    };
    visit(root.documentElement || root);
    return { nodes: out, deep: true };
  }

  function cleanGeminiPlain(node) {
    const clone = node.cloneNode(true);
    clone.querySelectorAll('.cdk-visually-hidden, .sr-only, [aria-hidden="true"], button, svg, style, script, noscript, message-actions, tts-control').forEach((n) => n.remove());
    return (clone.textContent || '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function cleanGeminiPrompt(value) {
    const text = String(value || '').trim();
    const prefix = /^(?:You said|Você disse)\s*:?\s*/i.exec(text);
    if (!prefix) return text;
    const rest = text.slice(prefix[0].length);
    const mid = Math.floor(rest.length / 2);
    const first = rest.slice(0, mid).trimEnd();
    if (first && first === rest.slice(mid).trimStart()) return first;
    if (/^(?:You said|Você disse)\s*\n+/i.test(text)) return text.replace(/^(?:You said|Você disse)\s*\n+/i, '').trim();
    return text;
  }

  // "[image]" for each picture and "[file: name]" for each document sent with a Gemini message.
  function geminiAttachments(node) {
    const marks = [];
    queryAllDeep('img', node).nodes.forEach((img) => {
      const src = img.currentSrc || img.src || '';
      if (/\.svg|gstatic\.com|profile/i.test(src) || (img.width && img.width < 32)) return; // icons
      marks.push('[image]');
    });
    queryAllDeep('.new-file-name, .file-name, [data-test-id*="file-name"]', node).nodes.forEach((n) => {
      const mark = `[file: ${(n.textContent || '').trim()}]`;
      if (mark !== '[file: ]' && !marks.includes(mark)) marks.push(mark);
    });
    return marks.join('\n');
  }

  function extractGeminiDom(withThinking = includeThinking) {
    const titleEl = document.querySelector('.conversation-title, [data-test-id="conversation-title"], h1[class*="title"]');
    const title = (
      (titleEl && titleEl.textContent) ||
      (document.title || 'Gemini Conversation').replace(/\s*[-|]\s*(Google\s+)?Gemini\s*$/i, '')
    ).trim();

    const userRes = queryAllDeep(GEMINI_USER_SEL);
    const modelRes = queryAllDeep(GEMINI_MODEL_SEL);
    const useDeep = userRes.deep || modelRes.deep;
    const userEls = filterTopLevel(userRes.nodes);
    const modelElsRaw = filterTopLevel(modelRes.nodes);
    const modelEls = modelElsRaw.filter((m) => !userEls.some((u) => m !== u && m.contains(u)));

    let all;
    if (useDeep) {
      const combined = queryAllDeep(GEMINI_ALL_SEL).nodes;
      const roleSetUser = new Set(userEls);
      const roleSetModel = new Set(modelEls);
      all = combined
        .filter((n) => roleSetUser.has(n) || roleSetModel.has(n))
        .map((node) => ({ role: roleSetUser.has(node) ? 'user' : 'assistant', node }));
    } else {
      const pairs = [
        ...userEls.map((node) => ({ role: 'user', node })),
        ...modelEls.map((node) => ({ role: 'assistant', node })),
      ];
      const roleMap = new Map(pairs.map((x) => [x.node, x.role]));
      all = sortByDocumentOrder(pairs.map((x) => x.node)).map((node) => ({ role: roleMap.get(node), node }));
    }

    const messages = [];
    for (const { role, node } of all) {
      if (node.closest && node.closest(GEMINI_SUMMARY_SEL)) continue;
      const summaries = role === 'assistant' ? filterTopLevel(Array.from(node.querySelectorAll(GEMINI_SUMMARY_SEL))) : [];
      let markdown = '';
      let plain = '';

      if (role === 'user') {
        // A message with a picture has extra boxes around it, so take the first box that really has text.
        const boxes = ['.query-text', '.user-query-bubble-with-background', '.user-query-bubble-container', 'user-query-content']
          .map((sel) => node.querySelector(sel)).filter(Boolean);
        const target = boxes.find((n) => cleanGeminiPlain(n)) || node;
        markdown = domToMarkdown(target);
        plain = cleanGeminiPlain(target);
        const fixedPlain = cleanGeminiPrompt(plain);
        if (fixedPlain !== plain) { plain = fixedPlain; markdown = fixedPlain; }
        else markdown = cleanGeminiPrompt(markdown);
        const attached = geminiAttachments(node);
        if (attached) {
          markdown = attached + (markdown ? '\n\n' + markdown : '');
          plain = attached + (plain ? '\n\n' + plain : '');
        }
      } else {
        const bodyMatches = filterTopLevel(
          Array.from(node.querySelectorAll(GEMINI_MODEL_BODY_SEL)).filter((n) => !n.closest(GEMINI_SUMMARY_SEL))
        );
        const sources = bodyMatches.length ? bodyMatches : [node];
        const mdParts = [];
        const plainParts = [];
        for (const src of sources) {
          let clean = src;
          if (summaries.length && src.querySelector(GEMINI_SUMMARY_SEL)) {
            clean = src.cloneNode(true);
            clean.querySelectorAll(GEMINI_SUMMARY_SEL).forEach((n) => n.remove());
          }
          const md = domToMarkdown(clean);
          const pl = cleanGeminiPlain(clean);
          if (md) mdParts.push(md);
          if (pl) plainParts.push(pl);
        }
        markdown = mdParts.join('\n\n').trim();
        plain = plainParts.join('\n\n').trim();
      }

      if (withThinking && summaries.length) {
        const text = summaries.map((n) => (n.innerText || n.textContent || '').trim()).filter(Boolean).join('\n');
        if (text) {
          const label = gemText('Raciocínio', 'Reasoning');
          markdown = '**' + label + '**\n\n' + text + '\n\n' + (markdown || plain);
          plain = label + '\n' + text + '\n\n' + plain;
        }
      }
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
      time: m.time || null,
      searchText: normalizeSearch(m.plain),
    }));

    return {
      platform,
      title: (res && res.title) || `${platform.name} Conversation`,
      url: location.href,
      exportedAt: new Date().toISOString(),
      created: (res && res.created) || null,
      updated: (res && res.updated) || null,
      messages,
    };
  }

  // ---------- Formatters (MD / TXT / JSON / Printable HTML + Batch) ----------
  // Formatters. English labels in the files are deliberate: they are file formats, and existing exports should keep matching.
  // "2026-12-22 17:14" in your own time zone, or nothing when the site does not tell us (Gemini).
  function messageTime(m) {
    const d = m.time ? new Date(m.time) : null;
    if (!d || isNaN(d)) return '';
    const two = (n) => String(n).padStart(2, '0');
    return ` · ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  }

  function formatMarkdownExport(conv, msgs, withFrontmatter) {
    const lines = [];
    if (withFrontmatter) {
      lines.push('---');
      lines.push('title: '+JSON.stringify(conv.title));
      lines.push(`platform: ${conv.platform.name}`);
      lines.push(`url: ${conv.url}`);
      if (conv.created) lines.push(`created: ${conv.created}`);
      if (conv.updated) lines.push(`updated: ${conv.updated}`);
      lines.push(`exported_at: ${conv.exportedAt}`);
      lines.push(`messages: ${msgs.length}`);
      lines.push('---', '');
    }
    lines.push(`# ${conv.title}`, '', `- **Platform:** ${conv.platform.name}`, `- **Source:** ${conv.url}`, `- **Exported:** ${conv.exportedAt.slice(0, 10)}`, '', '---', '');
    for (const m of msgs) {
      lines.push(`## ${m.role === 'user' ? 'User' : conv.platform.name}${messageTime(m)}`, '', m.markdown, '', '---', '');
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
      blocks.push(`[${m.role === 'user' ? 'USER' : conv.platform.name.toUpperCase()}]${messageTime(m)}`, m.plain, '', '----------------------------------------', '');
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
        ...(conv.created ? { created: conv.created } : {}),
        ...(conv.updated ? { updated: conv.updated } : {}),
        messageCount: msgs.length,
        messages: msgs.map(({ index, role, markdown, plain, time }) => ({ index, role, markdown, plain, ...(time ? { time } : {}) })),
      },
      null,
      2
    );
  }

  // Tiny, safe Markdown renderer for the HTML export: everything is escaped FIRST, then only
  // fenced code, inline code, bold and http(s) links are re-introduced. No raw HTML ever passes through.
  function renderMarkdownSafe(md) {
    const out = [];
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    const inline = (t) => {
      let h = escapeHtml(t);
      h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
      h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      h = h.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"<>]+)\)/g, '<a href="$2" rel="noopener noreferrer">$1</a>');
      return h;
    };
    let i = 0;
    while (i < lines.length) {
      const open = /^(`{3,})(.*)$/.exec(lines[i]);
      if (open) {
        const fence = open[1];
        const buf = [];
        i++;
        while (i < lines.length && !(lines[i].startsWith(fence) && lines[i].trim() === fence)) { buf.push(lines[i]); i++; }
        i++;
        out.push('<pre><code>' + escapeHtml(buf.join('\n')) + '</code></pre>');
        continue;
      }
      out.push(inline(lines[i]) + '\n');
      i++;
    }
    return out.join('');
  }

  // A self-contained HTML page. Press Ctrl+P and the browser does the PDF part for you.
  function formatHtmlExport(conv, msgs) {
    const itemsHtml = msgs
      .map((m) => {
        const isUser = m.role === 'user';
        const roleLabel = isUser ? 'User' : conv.platform.name;
        const body = renderMarkdownSafe(m.markdown);
        return `<section class="msg ${isUser ? 'user' : 'assistant'}"><div class="role">${escapeHtml(roleLabel + messageTime(m))}</div><div class="content">${body}</div></section>`;
      })
      .join('\n');

    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${escapeHtml(conv.title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 820px; margin: 32px auto; padding: 0 20px; color: #181c24; background: #fff; line-height: 1.6; }
  header { border-bottom: 2px solid #e5e7eb; padding-bottom: 14px; margin-bottom: 22px; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .meta { font-size: 13px; color: #5b6474; }
  .msg { border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; }
  .msg.user { background: #f8fafc; border-left: 4px solid #2563eb; }
  .msg.assistant { background: #fff; border-left: 4px solid ${conv.platform.color}; }
  .role { font-size: 11.5px; font-weight: 700; text-transform: uppercase; color: #475569; margin-bottom: 6px; }
  .content { font-size: 14px; word-break: break-word; white-space: pre-wrap; }
  .content pre { white-space: pre; overflow-x: auto; background: #f1f5f9; border-radius: 8px; padding: 10px 12px; margin: 8px 0; font-size: 12.5px; }
  .content code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .content :not(pre) > code { background: #eef2f7; border-radius: 4px; padding: 1px 4px; }
  .content a { color: #2563eb; }
  @media (prefers-color-scheme: dark) {
    body { background: #14161c; color: #e5e7eb; }
    header { border-bottom-color: #2d3340; }
    .meta, .role { color: #9aa4b5; }
    .msg { border-color: #2d3340; }
    .msg.user { background: #1a1f2b; }
    .msg.assistant { background: #14161c; }
    .content pre { background: #0d0f14; }
    .content :not(pre) > code { background: #232836; }
    .content a { color: #8ab4ff; }
  }
  @media print { body { margin: 0; background: #fff; color: #181c24; } .msg { break-inside: avoid; } }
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
    .ai-ce-actions,.ai-ce-download,.ai-ce-modes,.ai-ce-pair {display:flex;align-items:center;gap:5px}
    .ai-ce-actions {flex:1 0 100%;flex-wrap:wrap;gap:8px;padding-top:2px}
    .ai-ce-download {margin-left:0;flex-wrap:wrap;gap:8px}
    .ai-ce-modes {padding:4px;border-radius:10px;background:#eef1f8;gap:2px}
    .ai-ce-pair {padding-right:4px;border-radius:7px;gap:0}
    .ai-ce-modes .ai-ce-btn {color:#485368;background:transparent;border:0;min-height:31px}
    .ai-ce-modes .ai-ce-pair.active,.ai-ce-modes>.ai-ce-btn[aria-pressed="true"] {background:white;color:#4338ca;box-shadow:0 1px 4px #24295924}
    .ai-ce-pair.active button {color:#4338ca}
    #ai-ce-modal .ai-ce-qty {appearance:auto;box-sizing:border-box;width:56px;height:26px;background:#fff;border:1px solid #ccd2e2;font:600 13px system-ui;border-radius:5px;text-align:center;color:#1d2645}
    #ai-ce-modal input[type="checkbox"] {appearance:auto!important;display:inline-block!important;position:static!important;opacity:1!important;width:16px!important;height:16px!important;accent-color:#5046df;cursor:pointer;flex-shrink:0;margin:0 3px}
    #ai-ce-modal .ai-ce-download .ai-ce-select {height:35px;max-width:190px;appearance:auto;padding:0 6px}
    #ai-ce-modal .ai-ce-download .ai-ce-btn {height:35px;padding:0 16px;font-size:13px}
    #ai-ce-modal .ai-ce-reset {border:0;color:#5346cf;background:transparent}
    #ai-ce-modal .ai-ce-reset[hidden] {display:none}
    #ai-ce-modal .ai-ce-actions :focus-visible {outline:2px solid #5e55e9;outline-offset:2px}
    #ai-ce-modal .ai-ce-save-again {font-size:12px;font-weight:600;color:#4338ca;text-decoration:underline}
    #ai-ce-site-hide {appearance:none;font:600 16px system-ui;border:0;border-radius:6px;padding:2px 6px;cursor:pointer;color:inherit;background:transparent}
    #ai-ce-site-hide:hover {background:#8882}
    @media(max-width:860px){.ai-ce-download{margin-left:0}.ai-ce-actions{justify-content:space-between}.ai-ce-header{flex-wrap:wrap}}
    #ai-ce-modal .ai-ce-actions {align-items:center;gap:6px}
    #ai-ce-modal .ai-ce-download {flex:1 0 100%;justify-content:flex-end;align-items:center;gap:10px;border-top:1px solid #e8eaf2;padding-top:8px}
    #ai-ce-modal .ai-ce-content-options {display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-right:2px}
    #ai-ce-modal .ai-ce-field {display:flex;align-items:center;gap:6px;color:#525e76;font:500 12px system-ui}
    #ai-ce-modal .ai-ce-select {max-width:245px;appearance:auto}
    #ai-ce-modal .ai-ce-check {white-space:nowrap}
    #ai-ce-modal .ai-ce-body {overflow-anchor:none}
    #ai-ce-modal .ai-ce-yaml[hidden],#ai-ce-modal .ai-ce-field>span {display:none!important}
    #ai-ce-modal .ai-ce-download {padding-top:6px;gap:8px}
    #ai-ce-modal .ai-ce-bar {gap:6px;padding:7px 13px;justify-content:flex-start}
    #ai-ce-modal .ai-ce-list {gap:4px}
    #ai-ce-modal .ai-ce-chat-row {padding:6px 10px}
    #ai-ce-modal .ai-ce-download .ai-ce-select {height:32px}
    #ai-ce-modal .ai-ce-content-options {gap:7px;margin-right:2px}
    #ai-ce-modal .ai-ce-download {justify-content:flex-start;gap:7px}
    #ai-ce-modal .ai-ce-download .ai-ce-btn {padding:0 12px;height:32px}
    #ai-ce-modal .ai-ce-single {flex:0 1 auto;border:0;padding:0;max-width:100%}
    #ai-ce-modal .ai-ce-note {flex:1 1 100%;font-size:11.5px;line-height:1.4;color:#394778;background:#f2f5ff;border-radius:6px;padding:5px 9px}
    #ai-ce-modal .ai-ce-check {gap:3px}
    @media(max-width:850px){#ai-ce-modal .ai-ce-single {flex-basis:100%}}
    #ai-ce-modal .ai-ce-field {min-width:0}
    #ai-ce-modal .ai-ce-single {margin:0}
    #ai-ce-modal .ai-ce-body {min-height:80px}
    #ai-ce-modal .ai-ce-help-strip {padding:5px 13px}
    #ai-ce-modal .ai-ce-header {padding:7px 13px}
    #ai-ce-modal .ai-ce-modes {padding:2px}
    #ai-ce-modal .ai-ce-bar>.ai-ce-select {max-width:185px}
    #ai-ce-modal .ai-ce-bar>.ai-ce-search {flex:1 1 160px;min-width:110px}
    @media(max-width:680px){#ai-ce-modal .ai-ce-bar {max-height:38vh;overflow:auto}#ai-ce-modal .ai-ce-header {flex-wrap:wrap}}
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
    .ai-ce-kit-note { display: block; font-size: 12px; margin-bottom: 6px; color: inherit; opacity: 0.8; }
    .ai-ce-footer-mini {
      display: flex; align-items: center; justify-content: space-between;
      font-size: 11.5px; color: #6b7486; gap: 10px; flex-wrap: wrap;
    }
    .ai-ce-footer-mini a { color: #1d8ec2; text-decoration: none; font-weight: 600; }

    /* Dark theme: applied when the page itself is dark (see pageIsDark) */
    #ai-ce-backdrop[data-theme="dark"] { color-scheme: dark; background: rgba(0, 0, 0, 0.78); }
    [data-theme="dark"] #ai-ce-modal { background: #14161c; color: #e5e7eb; border-color: rgba(255,255,255,0.1); }
    [data-theme="dark"] .ai-ce-header, [data-theme="dark"] .ai-ce-bar, [data-theme="dark"] .ai-ce-footer { background: #1a1d26; border-color: #2d3340; }
    [data-theme="dark"] .ai-ce-title { color: #f3f4f6; }
    [data-theme="dark"] .ai-ce-tabs, [data-theme="dark"] .ai-ce-modes { background: #232836; }
    [data-theme="dark"] .ai-ce-tab { color: #c7cedb; }
    [data-theme="dark"] .ai-ce-tab:hover:not(.active) { background: rgba(129, 140, 248, 0.18); color: #e0e7ff; }
    [data-theme="dark"] .ai-ce-tab.ai-ce-tab-batch:not(.active) { background: #262c44; border-color: #3b4472; color: #c7d2fe; }
    [data-theme="dark"] .ai-ce-select, [data-theme="dark"] #ai-ce-modal .ai-ce-qty, [data-theme="dark"] .ai-ce-search,
    [data-theme="dark"] .ai-ce-btn, [data-theme="dark"] .ai-ce-close, [data-theme="dark"] .ai-ce-msg-copy, [data-theme="dark"] .ai-ce-chat-open {
      background: #232836; color: #e5e7eb; border-color: #3a4152;
    }
    [data-theme="dark"] .ai-ce-btn:hover:not(:disabled), [data-theme="dark"] .ai-ce-close:hover { background: #2d3446; color: #fff; }
    [data-theme="dark"] .ai-ce-btn-primary { background: #4f46e5; border-color: #4f46e5; color: #fff; }
    [data-theme="dark"] .ai-ce-btn-danger { background: #ef4444; border-color: #ef4444; color: #fff; }
    [data-theme="dark"] .ai-ce-search:focus { background: #1a1d26; }
    [data-theme="dark"] .ai-ce-check, [data-theme="dark"] #ai-ce-modal .ai-ce-field { color: #c7cedb; }
    [data-theme="dark"] .ai-ce-modes .ai-ce-btn { background: transparent; color: #c7cedb; }
    [data-theme="dark"] .ai-ce-modes .ai-ce-pair.active, [data-theme="dark"] .ai-ce-modes>.ai-ce-btn[aria-pressed="true"] { background: #14161c; color: #c7d2fe; }
    [data-theme="dark"] .ai-ce-pair.active button { color: #c7d2fe; }
    [data-theme="dark"] #ai-ce-modal .ai-ce-download { border-top-color: #2d3340; }
    [data-theme="dark"] #ai-ce-modal .ai-ce-note { background: #1e2438; color: #c7d2fe; }
    [data-theme="dark"] #ai-ce-modal .ai-ce-reset, [data-theme="dark"] #ai-ce-modal .ai-ce-save-again { color: #a5b4fc; background: transparent; }
    [data-theme="dark"] .ai-ce-help-strip { background: #1a1d26; border-color: #2d3340; color: #aab3c5; }
    [data-theme="dark"] .ai-ce-help-strip strong { color: #f3f4f6; }
    [data-theme="dark"] .ai-ce-empty { color: #9aa4b5; }
    [data-theme="dark"] .ai-ce-msg, [data-theme="dark"] .ai-ce-chat-row { background: #1a1d26; border-color: #2d3340; }
    [data-theme="dark"] .ai-ce-msg.user { background: #1c2230; }
    [data-theme="dark"] .ai-ce-role, [data-theme="dark"] .ai-ce-chat-date { color: #9aa4b5; }
    [data-theme="dark"] .ai-ce-msg-text { color: #e5e7eb; }
    [data-theme="dark"] .ai-ce-chat-title { color: #f3f4f6; }
    [data-theme="dark"] .ai-ce-chat-row:hover { background: #20263a; border-color: #3b4472; }
    [data-theme="dark"] .ai-ce-chat-row.checked { background: #262c44; border-color: #6366f1; }
    [data-theme="dark"] .ai-ce-proj-tag { background: #262c44; color: #c7d2fe; }
    [data-theme="dark"] .ai-ce-kofi-card { background: #17232b; border-color: #25404f; }
    [data-theme="dark"] .ai-ce-kofi-text { color: #b8c2d0; }
    [data-theme="dark"] .ai-ce-kofi-title { color: #f3f4f6; }
    [data-theme="dark"] .ai-ce-footer-mini { color: #9aa4b5; }
    [data-theme="dark"] .ai-ce-num-wrap { background: #232836; border-color: #3a4152; color: #c7cedb; }
    #ai-ce-modal :focus-visible { outline: 2px solid #818cf8; outline-offset: 2px; }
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
  let withFrontmatter = readPref(STORAGE_KEYS.yamlFrontmatter, true);
  let includeThinking = readPref(STORAGE_KEYS.includeThinking, false);
  let btnHidden = readPref(STORAGE_KEYS.btnHidden, false); // shrunk to a small tab at the edge
  let btnOff = readPref(STORAGE_KEYS.btnOff, false); // no button on the page at all; the toolbar icon still works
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
  let batchProgress="";
  let batchStatus = '';
  let chatgptOffset = 0, gptDone = false;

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
      if(isBatchExporting && batchProgress){setHelp('',batchStatus);return;}
      const n = selectedChatIds.size;
      setHelp(
        n ? t(n === 1 ? 'ai_help_selected_one' : 'ai_help_selected_other', n) : t('ai_help_found', allChats.length),
        batchStatus || gemText('Escolha os chats e o formato para baixar.','Choose chats and a download format.')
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
  function setLauncher(hidden, off = false) {
    btnHidden = hidden;
    btnOff = off;
    writePref(STORAGE_KEYS.btnHidden, hidden);
    writePref(STORAGE_KEYS.btnOff, off);
    for (const id of ['ai-ce-site-hide', 'ai-ce-header-btn', 'ai-ce-sidebar-btn']) document.getElementById(id)?.remove();
    renderLauncher();
    syncPlacement();
  }
  function renderLauncher() {
    if (!launcher) return;
    launcher.replaceChildren();
    launcher.classList.toggle('ai-ce-collapsed', btnHidden);
    if (btnHidden) {
      const tab = el('button', 'ai-ce-tab-btn', t('ai_launcher_tab'));
      tab.type = 'button';
      tab.onclick = () => {
        setLauncher(false);
        openModal('current');
      };
      launcher.appendChild(tab);
      return;
    }
    const pill = el('div', 'ai-ce-pill');
    const openBtn = el('button', 'ai-ce-open-btn', t('ai_export_chat'));
    openBtn.type = 'button';
    openBtn.onclick = () => openModal('current');
    const hideBtn = el('button', 'ai-ce-hide-btn', '›');
    hideBtn.type = 'button';
    hideBtn.title = gemText('Reduzir o botão', 'Shrink the button');
    hideBtn.setAttribute('aria-label', hideBtn.title);
    hideBtn.onclick = (e) => {
      e.stopPropagation();
      setLauncher(true);
    };
    pill.append(openBtn, hideBtn);
    launcher.appendChild(pill);
  }

  // Ko-fi card until dismissed, a quiet one-line footer afterwards.
  function renderFooter() {
    if (!footerArea) return;
    footerArea.replaceChildren();
    // Inside the 5-in-1 kit this text exists; there, advertising the kit would be silly.
    if (t('kit_subtitle') === 'kit_subtitle') {
      const kit = el('a', 'ai-ce-kit-note', t('ai_kit_note'));
      kit.href = KOFI_URL;
      kit.target = '_blank';
      kit.rel = 'noopener noreferrer';
      footerArea.appendChild(kit);
    }
    const toggle = el('label', 'ai-ce-check ai-ce-show-btn');
    toggle.title = gemText('Desligado, a extensão abre só pelo ícone na barra do navegador.', 'When off, the extension opens only from its icon in the browser toolbar.');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = !btnOff;
    box.onchange = () => setLauncher(false, !box.checked);
    toggle.append(box, document.createTextNode(gemText('Mostrar botão na página', 'Show button on the page')));
    toggle.append(globalThis.SAUDALABS_I18N.picker());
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
      footerArea.append(card, toggle);
    } else {
      const mini = el('div', 'ai-ce-footer-mini');
      mini.appendChild(el('span', '', t('ai_footer_local')));
      const supportLink = el('a', '', t('ai_footer_support'));
      supportLink.href = KOFI_URL;
      supportLink.target = '_blank';
      supportLink.rel = 'noopener noreferrer';
      mini.append(supportLink, toggle);
      footerArea.appendChild(mini);
    }
  }

  // Briefly swaps a button's label (Saved, Copied...) and puts it back.
  function flashButton(btn, label) {
    if (btn.dataset.orig === undefined) btn.dataset.orig = btn.textContent;
    btn.textContent = label;
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => { btn.textContent = btn.dataset.orig; delete btn.dataset.orig; }, 1300);
  }

  // Builds the toolbar of the 'Current Chat' tab; the message list is drawn by renderCurrentMessages.
  const formats=['md','txt','pdf','json','html'];
  function yamlControl(busy) {
    const label=el('label','ai-ce-check ai-ce-yaml');
    const cb=el('input');cb.type='checkbox';cb.checked=withFrontmatter;cb.disabled=busy;
    label.title=gemText('YAML adiciona título, origem, data e quantidade de mensagens no início do Markdown.','YAML adds title, source, date and message count at the top of Markdown.');
    cb.title=label.title;cb.setAttribute('aria-label',label.title);
    cb.onchange=()=>{withFrontmatter=cb.checked;writePref(STORAGE_KEYS.yamlFrontmatter,cb.checked);};
    label.append(cb,document.createTextNode('YAML'));return label;
  }
  function searchButton(action,busy=false){
    const b=el('button','ai-ce-btn',gemText('Buscar','Search'));b.type='button';b.disabled=busy;
    b.title=gemText('Aplicar a busca e localizar os resultados disponíveis.','Apply the search and find available results.');
    b.onclick=action;return b;
  }
  function renderCurrentTab() {
    controlsBar.replaceChildren();bodyArea.replaceChildren();
    const L=gemText,search=el('input','ai-ce-search');
    search.type='search';search.value=searchQuery;search.placeholder=t('ai_search_messages');
    search.setAttribute('aria-label',search.placeholder);
    const apply=()=>{searchQuery=search.value;renderCurrentMessages();};
    search.oninput=apply;search.onkeydown=e=>{if(e.key==='Enter')apply();};
    const refresh=el('button','ai-ce-btn','↻');refresh.type='button';refresh.title=t('ai_help_refresh_body');
    refresh.onclick=()=>loadCurrentChat();
    const row=el('div','ai-ce-download ai-ce-single');
    const contents=contentOptions(false,isBatchExporting,renderCurrentMessages);
    const yaml=yamlControl(isBatchExporting);
    const format=el('select','ai-ce-select');
    format.setAttribute('aria-label',L('Formato','Format'));format.title=L('Formato do arquivo','File format');
    for(const value of formats){
      const opt=el('option','',value.toUpperCase());opt.value=value;opt.selected=value===batchFormat;format.appendChild(opt);
    }
    format.disabled=isBatchExporting;
    const sync=()=>{yaml.hidden=batchFormat!=='md';};
    format.onchange=()=>{batchFormat=format.value;sync();};sync();
    const copy=el('button','ai-ce-btn',t('ai_copy_md'));copy.type='button';copy.title=t('ai_help_copy_body');
    copy.onclick=async()=>{
      const msgs=getFilteredMessages();if(!msgs.length||isLoadingCurrent)return;
      const ok=await copyToClipboard(formatMarkdownExport(convData,msgs,withFrontmatter));
      flashButton(copy,ok?t('ai_flash_copied'):t('ai_flash_failed'));
    };
    const save=el('button','ai-ce-btn ai-ce-btn-primary',L('Baixar chat','Download chat'));save.type='button';
    save.title=L('Baixar apenas as mensagens visíveis no filtro.','Download only the messages matching the filter.');
    save.onclick=()=>{
      const msgs=getFilteredMessages();if(!msgs.length||isLoadingCurrent)return;
      const data=oneFile(convData,msgs,batchFormat);
      downloadBlob(safeFilename(convData.title)+'.'+batchFormat,data,mimeFor(batchFormat));
      flashButton(save,t('ai_flash_saved'));
    };
    contents.appendChild(yaml);row.append(contents,copy,format,save);
    controlsBar.append(search,searchButton(apply),refresh,row);renderCurrentMessages();
  }
  function mimeFor(fmt){
    return {pdf:'application/pdf',html:'text/html;charset=utf-8',txt:'text/plain;charset=utf-8',json:'application/json;charset=utf-8',md:'text/markdown;charset=utf-8'}[fmt];
  }
  function oneFile(c,msgs,fmt){
    if(fmt==='pdf')return chatPdf([{...c,messages:msgs,platform:c.platform.name}]);
    if(fmt==='txt')return formatPlainExport(c,msgs);
    if(fmt==='json')return formatJsonExport(c,msgs);
    if(fmt==='html')return formatHtmlExport(c,msgs);
    return formatMarkdownExport(c,msgs,withFrontmatter);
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
      const container=linkEl.closest('[data-project-name],[data-gem-name],[data-notebook-name]');
      const project=container?.getAttribute('data-project-name') || container?.getAttribute('data-gem-name') || container?.getAttribute('data-notebook-name');
      if(project) return project.trim();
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

  const gemApi = typeof browser !== 'undefined' ? browser : chrome;
  const gemPorts = new Set();

  const gemRoute = /^\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+|notebook\/[\w-]+)\/[\w-]+\/?$/;
  const gemText = (pt,en) => uiLocale().startsWith('pt') ? pt : en;
  const sideSelector='nav,aside,bard-sidenav,conversations-list,mat-nav-list,mat-sidenav,[role="navigation"],[data-test-id="conversation-list"],.conversation-items-container';
  function gemLinks() {
    const links=new Map(), names=new Map();
    for(const entry of document.querySelectorAll('a[href*="/gem/"],a[href*="/notebook/"]')){
      if(entry.closest('message-content,model-response,user-query,#ai-ce-backdrop'))continue;
      const match=(entry.getAttribute('href')||'').match(/\/(gem|notebook)\/([\w-]+)\/?(?:[?#].*)?$/);
      const title=entry.textContent.trim();
      if(match && title)names.set(match[1]+'/'+match[2],title);
    }
    const nodeRes = queryAllDeep('a[href], [data-conversation-id], [data-chat-id], [routerlink], [data-test-id="conversation"]');
    const nodes = nodeRes.nodes;
    for(const node of nodes) {
      if(node.closest && node.closest('model-response,user-query,message-content,.ai-ce-chat-row,#ai-ce-backdrop')) continue;
      const side=node.closest && node.closest(sideSelector);
      const id=node.getAttribute('data-conversation-id') || node.getAttribute('data-chat-id');
      let href=node.getAttribute('href') || node.getAttribute('routerlink');
      if(!href && side && id && /^[\w-]+$/.test(id)) href=(location.pathname.match(/^\/u\/\d+/)?.[0]||'')+'/app/'+id.replace(/^c_/,'');
      if(!href) continue;
      let url;
      try {url=new URL(href,location.href)} catch {continue}
      if(url.origin!==location.origin || !gemRoute.test(url.pathname) || url.username || url.password) continue;
      url.hash='';
      const title=(node.querySelector('.conversation-title')?.textContent || node.textContent.trim() || node.getAttribute('aria-label') || node.title || '').replace(/\s+/g,' ').trim();
      if(!title || /\/(?:library|gems|settings|scheduled|notebooks|activity|explore|extensions|saved|new)\/?$/i.test(url.pathname)) continue;
      const key=url.pathname.replace(/\/$/,'');
      const group=url.pathname.match(/\/((?:gem|notebook)\/[\w-]+)\//);
      const project=(group && names.get(group[1])) || detectSidebarGroup(node,url.pathname,'gemini');
      if(!links.has(key)) links.set(key,{id:url.href,url:url.href,title,project,updated:t('ai_sidebar'),node});
    }
    return links;
  }
  function gemScroller(links) {
    const roots=[...Array.from(links.values(),x=>x.node.parentElement).slice(0,6),...document.querySelectorAll('conversations-list, bard-sidenav, infinite-scroller.chat-list, [data-test-id="conversation-list"]')];
    for (const root of roots) {
      for(let e=root;e && e!==document.body && e!==document.documentElement;e=e.parentElement) {
        if(e.clientHeight && e.scrollHeight>e.clientHeight+2 && /auto|scroll|overlay/.test(getComputedStyle(e).overflowY)) return e;
      }
    }
  }
  async function scanGemini(limit=0) {
    let links=gemLinks();
    const scroller=gemScroller(links),start=scroller?.scrollTop;
    const previous=allChats;
    const found=new Map(),deadline=Date.now()+(limit===Infinity||limit>100?120000:15000);
    let stalled=0,partial=false, bottomChecks=0, lastHeight=0;
    try {
      if(scroller && start>0) {
        scroller.scrollTop=0;
        await sleep(160);
        links=gemLinks();
      }
      for(let round=0; !batchStopRequested; round++) {
        const before=found.size;
        for(const [key,{node,...item}] of links) found.set(key,item);
        allChats=Array.from(found.values());
        if(!limit || getFilteredChats().length>=limit) break;
        stalled=before===found.size ? stalled+1 : 0;
        const bottom=scroller && scroller.scrollTop+scroller.clientHeight>=scroller.scrollHeight-3;
        bottomChecks=bottom && before===found.size && lastHeight===scroller.scrollHeight?bottomChecks+1:0;
        lastHeight=scroller?.scrollHeight||0;
        const waiting=document.querySelector('bard-sidenav [role="progressbar"], conversations-list mat-spinner, conversations-list [aria-busy="true"]');
        if(!scroller || (bottomChecks>=9 && !waiting) || (stalled>=18 && !bottom) || Date.now()>=deadline || round>=900) {
          partial=!!scroller && (scroller.scrollTop+scroller.clientHeight<scroller.scrollHeight-3 || Date.now()>=deadline || round>=900 || !!waiting);
          break;
        }
        batchStatus=gemText('Procurando conversas… ','Scanning chats… ')+found.size;
        defaultHelpText();
        const old=scroller.scrollTop;
        if(bottom && (bottomChecks===3 || bottomChecks===7)) {
          scroller.scrollTop=Math.max(0,old-60);await sleep(100);
        }
        scroller.scrollTop=Math.min(scroller.scrollHeight-scroller.clientHeight,old+Math.floor(scroller.clientHeight*0.9));
        await sleep(scroller.scrollTop>old+1?110:470);
        links=gemLinks();
      }
    } finally {
      if(scroller && scroller.scrollTop!==start) scroller.scrollTop=start;
    }
    if(limit && previous.length && (limit!==Infinity || batchStopRequested || partial || !found.size)) {
      const seen=new Set(allChats.map(c=>c.id));
      allChats.push(...previous.filter(c=>!seen.has(c.id)));
    }
    const ids=new Set(allChats.map(c=>c.id));
    for(const id of selectedChatIds) if(!ids.has(id)) selectedChatIds.delete(id);
    batchStatus=!allChats.length ? gemText('Nenhum link de conversa detectado. Abra a barra lateral e reexamine.','No chat links detected. Open the sidebar and rescan.') :
      partial ? gemText('Busca parcial. Mostrando os chats encontrados.','Partial scan. Showing found chats.') :
      gemText('Confira os chats encontrados antes de baixar.','Review the chats found before downloading.');
    return !batchStopRequested && activeTab==='all' && allChats.length>0;
  }
  // The extension background polls the document. Hidden tabs may throttle timers.
  let gemSample={path:'',signature:'',since:0};
  function sampleGemini(url,withThinking) {
    const key=p=>p.replace(/^\/u\/\d+/,'').replace(/\/$/,'');
    if(key(location.pathname)!==key(new URL(url).pathname)) return {wait:'route'};
    const verification=document.querySelector('iframe[src*="recaptcha/api2/bframe"],iframe[src*="recaptcha/enterprise/bframe"],#captcha-form');
    if(verification && verification.getClientRects().length && getComputedStyle(verification).visibility==='visible' && verification.getBoundingClientRect().height>30) return {wait:'verification'};
    const els = queryAllDeep(GEMINI_ALL_SEL).nodes;
    if(!els.length) return {wait:'empty'};
    let scroller = els[0].parentElement || (els[0].getRootNode && els[0].getRootNode().host) || null;
    while(scroller && scroller!==document.body && !(scroller.scrollHeight>scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
      scroller = scroller.parentElement || (scroller.getRootNode && scroller.getRootNode().host) || null;
    }
    if(scroller && scroller!==document.body && scroller.scrollTop>0) scroller.scrollTop=0;
    const signature=[els.length,els[0].textContent.slice(0,120),els[els.length-1].textContent.length,scroller?.scrollHeight].join('|');
    if(gemSample.signature!==signature || gemSample.path!==url) gemSample={path:url,signature,since:Date.now()};
    if(Date.now()-gemSample.since<(withThinking?1550:950)) return {wait:'loading'};
    const {messages}=extractGeminiDom(withThinking);
    if(!messages.length) return {wait:'empty'};
    if(!messages.some(m=>m.role==='assistant')) return {wait:'no-response'};
    return {messages,url};
  }
  if(location.hostname==='gemini.google.com') gemApi.runtime.onMessage.addListener((msg,sender,respond)=>{
    if(msg?.type!=='SAUDA_GEMINI_READ' || sender.id!==gemApi.runtime.id) return;
    if(msg.helper && !document.getElementById('ai-ce-helper-status')){
      const note=el('div','',gemText('SaudaLabs · Lendo seus chats. Esta janela troca de chat sozinha e fecha no fim.','SaudaLabs · Reading your chats. This window switches chats by itself and closes at the end.'));
      note.id='ai-ce-helper-status';
      note.style.cssText='position:fixed;bottom:12px;left:12px;max-width:85vw;z-index:2147483647;pointer-events:none;padding:9px 13px;border-radius:9px;background:#353090;color:white;font:600 12px/1.4 system-ui';
      document.body.appendChild(note);
    }
    try { respond(sampleGemini(msg.url,!!msg.withThinking)); } catch (_) { respond({error:'extract'}); }
    return false;
  });
  let gemConnection=null;
  const pendingGem=new Map();
  function closeGemSession(){
    const port=gemConnection;gemConnection=null;
    if(port) {try{port.disconnect();}catch(_){}}
    for(const cancel of [...gemPorts])cancel();
  }
  function fetchGemini(item) {
    if(!gemConnection) {
      const port=gemApi.runtime.connect({name:'sauda-gemini-batch'});
      gemConnection=port;
      port.onDisconnect.addListener(()=>{if(port===gemConnection) closeGemSession();});
      port.onMessage.addListener(data=>{
        if(data.progress) {
          batchStatus=(data.progress==='verification'?gemText('Verifique a janela do Google.','Check the Google window.'):gemText('Lendo na janela pequena.','Reading in the small window.'))+' '+batchProgress;
          if(activeTab==='all') defaultHelpText();
          return;
        }
        pendingGem.get(data.key)?.(data);
      });
    }
    return new Promise((resolve,reject)=>{
      const key=item.id;
      const cancel=()=>finish({error:'connection'});
      const timer=setTimeout(()=>finish({error:'timeout'}),240000);
      function finish(data) {
        if(!gemPorts.delete(cancel))return;
        clearTimeout(timer);pendingGem.delete(key);
        if(data?.url===item.url && data.messages?.length)resolve({title:item.title,url:item.url,messages:data.messages});
        else reject(Object.assign(Error(data?.error||'connection'),{stopped:batchStopRequested}));
      }
      gemPorts.add(cancel);pendingGem.set(key,finish);
      try {gemConnection.postMessage({key,url:item.url,withThinking:includeThinking});}catch(_){cancel();}
    });
  }

  // Fills the 'All Chats' tab: by API on ChatGPT and Claude, by scanning sidebar links elsewhere.
  async function loadAllChatsList(append = false, limit = 0) {
    const platform = detectPlatform();
    if (isLoadingChats || isBatchExporting) return;
    if (platform.id === 'gemini') {
      isLoadingChats=true;
      batchStopRequested=false;
      renderAllTab();
      try { return await scanGemini(limit); }
      catch (_) { batchStatus=t('ai_batch_load_failed',platform.name); return false; }
      finally {
        isLoadingChats=false;
        batchStopRequested=false;
        if (activeTab==='all') renderAllTab();
      }
      return;
    }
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
    batchStopRequested=false;
    batchStatus=t('ai_batch_loading',platform.name);
    renderAllTab();

    try {
      if (platform.id === 'chatgpt') {
        if(!append) {chatgptOffset=0;gptDone=false;}
        const ids=new Set(allChats.map(c=>c.id));
        const pages=new Set();
        while(!gptDone && !batchStopRequested) {
          const batch=await listChatGptConversations(chatgptOffset,50);
          if(batchStopRequested) break;
          const pageSize=batch.pageSize;
          const signature=batch.map(c=>c.id).join('|');
          if(pages.has(signature) && pageSize) throw Error('Repeated page');
          pages.add(signature);
          for(const c of batch) if(!ids.has(c.id)){ids.add(c.id);allChats.push(c);}
          if(pageSize==null) throw Error('Missing conversation list');
          chatgptOffset+=pageSize;
          gptDone=pageSize===0 || (Number.isFinite(batch.total) ? chatgptOffset>=batch.total : pageSize<50);
          if(!limit || getFilteredChats().length>=limit || gptDone) break;
          batchStatus=gemText('Carregadas: ','Loaded: ')+allChats.length;
          defaultHelpText();
          await sleep(180);
        }
      } else if(platform.id==='claude') {
        const list=await listClaudeConversations();
        if(!list.length && allChats.length) throw Error('Claude unavailable');
        if(!batchStopRequested) allChats=list;
      }
      batchStatus=batchStopRequested ? gemText('Busca interrompida.','Scan stopped.') :
        allChats.length ? t('ai_batch_loaded',allChats.length) : t('ai_batch_none',platform.name);
      return !batchStopRequested && activeTab==='all' && allChats.length>0;
    } catch (_) {
      batchStatus=t('ai_batch_load_failed',platform.name);
      return false;
    } finally {
      isLoadingChats=false;
      batchStopRequested=false;
      if(activeTab==='all') renderAllTab();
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
    if(platform.id==='gemini' && getFilteredChats().length<target && !await loadAllChatsList(false,target)) return;
    if(platform.id==='chatgpt' && getFilteredChats().length<target && !gptDone && !await loadAllChatsList(true,target)) return;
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

  // Fetches the checked chats with two workers, then bundles them into one MD, TXT or JSON file.
  async function runBatchExport(fmt) {
    if (isBatchExporting || isLoadingChats) return;
    const platform = detectPlatform();
    const chosen = getFilteredChats().filter((c) => selectedChatIds.has(c.id) && !c.sidebarOnly);
    if (!chosen.length) return;

    batchProgress='';
    isBatchExporting = true;
    batchStopRequested = false;
    renderAllTab();
    const exported = [];
    const failed = [];
    let issue="";
    const empty = [];
    let attempted = 0;

    try {
      const results = new Array(chosen.length);
      let cursor=0, completed=0, ready=0;
      function progress(){
        batchProgress=gemText('No arquivo: ','In file: ')+ready+' / '+chosen.length+
          gemText(' · Em leitura: ',' · Reading: ')+(cursor-completed)+
          gemText(' · Falhas: ',' · Failed: ')+failed.length+
          gemText(' · Sem mensagens: ',' · Empty: ')+empty.length;
        batchStatus=batchProgress;
        if(activeTab==='all')defaultHelpText();
      }
      async function worker() {
        while (!batchStopRequested && cursor<chosen.length) {
          const i=cursor++, item=chosen[i];
          attempted++;
          progress();
          try {
            const conv=platform.id==='gemini' ? await fetchGemini(item) : await fetchBatchChat(platform,item.id);
            if(conv?.messages) conv.messages=conv.messages.filter(m=>m.role==='user'?includeUser:includeAssistant);
            if (conv?.messages?.length) results[i]={...conv,project:item.project||'General',platform:platform.name,exportedAt:new Date().toISOString()};
            else empty.push(item.title);
          } catch(err) {
            if(err?.stopped) { attempted--; return; }
            failed.push(item.title);
            if(platform.id==='gemini') issue=String(err.message);
            if(err?.status===429)batchStopRequested=true;
          }
          if(results[i])ready++;
          completed++;progress();
          if (platform.id!=='gemini' && cursor<chosen.length) await sleep(250);
        }
      }
      await Promise.all([worker(),worker()]);
      exported.push(...results.filter(Boolean));
      if(failed.length || empty.length || batchStopRequested) {
        batchMode='manual';
        results.forEach((conv,i)=>{if(conv)selectedChatIds.delete(chosen[i].id);});
      }
      if (!exported.length) {
        batchStatus = `${t('ai_batch_none_fetched')} ${batchSummary(0, attempted, failed, empty)}`;
        return;
      }

      const stamp = new Date().toISOString().slice(0, 10);
      if(splitFiles) {
        saveBatchFile(`${platform.id}-${exported.length}-chats-${stamp}.zip`,chatArchive(exported,fmt,platform),'application/zip');
      } else if(fmt==='pdf'){
        saveBatchFile(`${platform.id}-batch-${exported.length}-chats-${stamp}.pdf`,chatPdf(exported),'application/pdf');
      } else if(fmt==='html') {
        const combined=exported.flatMap(c=>[{role:'assistant',markdown:c.title+'\n'+c.url},...c.messages]);
        const html=formatHtmlExport({platform,title:platform.name+' ('+exported.length+')',url:location.origin,exportedAt:new Date().toISOString()},combined);
        saveBatchFile(`${platform.id}-batch-${exported.length}-chats-${stamp}.html`,html,'text/html;charset=utf-8');
      } else if (fmt === 'json') {
        saveBatchFile(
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
        saveBatchFile(`${platform.id}-batch-${exported.length}-chats-${stamp}.txt`, txt, 'text/plain;charset=utf-8');
      } else {
        const md = [
          ...(withFrontmatter?['---','title: '+JSON.stringify(platform.name+' Batch Export'),'platform: '+JSON.stringify(platform.name),'exported_at: '+stamp,'chats: '+exported.length,'messages: '+exported.reduce((n,c)=>n+c.messages.length,0),'---','']:[]),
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
        saveBatchFile(`${platform.id}-batch-${exported.length}-chats-${stamp}.md`, md, 'text/markdown;charset=utf-8');
      }

      batchStatus = `${batchSummary(exported.length, attempted, failed, empty)} (.${splitFiles?'zip':fmt})`;
    } catch (error) {
      batchStatus=gemText('Falha ao gerar o arquivo. Tente um lote menor.','Could not create file. Try a smaller batch.');
    } finally {
      closeGemSession();
      if(issue) batchStatus+=' '+gemText('Falha no Gemini','Gemini error')+' ('+issue+'). '+gemText('Tente novamente os chats que ficaram marcados.','Retry the chats that remain selected.');
      if(batchStopRequested)batchStatus=gemText('Lote interrompido. No arquivo: ','Batch stopped. In file: ')+exported.length+' / '+chosen.length+
        gemText(' · Falhas: ',' · Failed: ')+failed.length+gemText(' · Sem mensagens: ',' · Empty: ')+empty.length+
        gemText(' · Não concluídos: ',' · Unfinished: ')+(chosen.length-attempted);
      isBatchExporting = false;
      batchStopRequested = false;
      if (activeTab==='all') renderAllTab();else {renderCurrentTab();setHelp(gemText('Vários chats','Multiple chats'),batchStatus);}
    }
  }

  let batchMode='recent', batchFormat='md', splitFiles=false, searchTimer=0;
  function previewBatch() {
    const matches=getFilteredChats().filter(c=>!c.sidebarOnly);
    if(batchMode==='manual') {
      const valid=new Set(matches.map(c=>c.id));
      for(const id of selectedChatIds) if(!valid.has(id)) selectedChatIds.delete(id);
      return;
    }
    selectedChatIds.clear();
    for(const c of batchMode==='all'?matches:matches.slice(0,latestCount)) selectedChatIds.add(c.id);
  }
  function cancelLookup() {
    clearTimeout(searchTimer);searchTimer=0;
  }
  async function findBatch(limit) {
    cancelLookup();
    if(isLoadingChats || isBatchExporting || activeTab!=='all') return;
    const id=detectPlatform().id;
    if((id==='chatgpt' && gptDone) || (id==='claude' && allChats.length)) { renderAllTab();return; }
    await loadAllChatsList(id==='chatgpt',limit);
  }
  async function downloadBatch() {
    cancelLookup();
    if(isLoadingChats || isBatchExporting || !selectedChatIds.size || (!includeUser && !includeAssistant)) return;
    await runBatchExport(batchFormat);
  }
  function contentOptions(batch,busy,onUpdate) {
    const box=el('div','ai-ce-content-options');
    const add=(text,value,change)=>{
      const label=el('label','ai-ce-check');
      const cb=el('input');cb.type='checkbox';cb.checked=value;cb.disabled=busy;
      cb.onchange=()=>{change(cb.checked);onUpdate();};
      label.append(cb,document.createTextNode(text));box.appendChild(label);
      return label;
    };
    add(t('ai_chk_user'),includeUser,v=>{includeUser=v;});
    add(t('ai_chk_ai'),includeAssistant,v=>{includeAssistant=v;});
    const platform=detectPlatform();
    if(platform.supportsBatchApi || platform.id==='gemini'){
      const think=add('🧠',includeThinking,v=>{
        includeThinking=v;writePref(STORAGE_KEYS.includeThinking,v);
        if(batch) convData=null; else loadCurrentChat();
      });
      think.title=platform.id==='gemini'
        ? gemText('Raciocínio no Gemini — inclui apenas os resumos disponíveis. Pode demorar bastante, principalmente com muitos chats.','Gemini reasoning — includes only available summaries. This can take a long time, especially with many chats.')
        : gemText('Raciocínio — inclui os resumos que a plataforma disponibiliza.','Reasoning — includes summaries made available by the service.');
      think.firstChild.title=think.title;
      think.firstChild.setAttribute('aria-label',think.title);
    }
    return box;
  }
  function renderAllTab() {
    controlsBar.replaceChildren();
    const platform=detectPlatform();
    const busy=isLoadingChats || isBatchExporting;
    const supported=platform.supportsBatchApi || platform.id==='gemini';
    const L=gemText;
    function button(label,fn,cls='') {
      const b=el('button','ai-ce-btn '+cls,label);
      b.type='button'; b.onclick=fn; b.disabled=busy;
      return b;
    }
    const search=el('input','ai-ce-search');
    search.type='search';search.value=batchSearch;search.disabled=busy;
    search.placeholder=t('ai_search_chats',platform.name);
    search.setAttribute('aria-label',search.placeholder);
    controlsBar.appendChild(search);
    if(supported){
      const runSearch=()=>{
        cancelLookup();batchSearch=search.value;refresh();
        findBatch(batchMode==='recent'?latestCount:Infinity);
      };
      const find=searchButton(runSearch,busy);
      find.title=L('Busca chats pelo título ou projeto, respeitando a quantidade escolhida.','Search titles or projects using the selected count.');
      search.onkeydown=e=>{if(e.key==='Enter') runSearch();};
      controlsBar.appendChild(find);
    }
    if(lastBatchFile && !busy) {
      const again=el('a','ai-ce-save-again',L('Salvar último arquivo','Save last file'));
      again.href=lastBatchFile.url;again.download=lastBatchFile.filename;again.title=lastBatchFile.filename;
      controlsBar.appendChild(again);
    }
    const projects=[...new Set(allChats.map(c=>c.project||'General'))].sort();
    if(selectedProject!=='ALL' && !projects.includes(selectedProject)) projects.push(selectedProject);
    if(supported || projects.length>1) {
      const filter=el('select','ai-ce-select');
      filter.title=L('Filtra os chats pelos grupos identificados. Notebooks sem links de conversas não aparecem.','Filter by detected chat groups. Notebooks without chat links do not appear.');
      filter.disabled=busy;filter.setAttribute('aria-label',L('Projeto','Project'));
      for(const p of ['ALL',...projects]) {
        const opt=el('option','',p==='ALL'?platform.id==='gemini'?L('Todos os grupos','All groups'):L('Todos os projetos','All projects'):p==='General'?t('ai_project_general'):p);
        opt.value=p;opt.selected=p===selectedProject;filter.appendChild(opt);
      }
      if(platform.id==='gemini' || (platform.id==='chatgpt' && !gptDone)){
        const discover=el('option','',L('Carregar lista completa…','Load full chat list…'));
        discover.value='__discover__';filter.appendChild(discover);
      }
      filter.onchange=()=>{
        if(filter.value==='__discover__'){filter.value=selectedProject;findBatch(Infinity);return;}
        selectedProject=filter.value;cancelLookup();
        if(batchMode==='manual') batchMode='all';
        if(supported){refresh();if(batchMode==='all')findBatch(Infinity);else scheduleRecent();}
        else renderAllChatsList();
      };
      controlsBar.appendChild(filter);
    }
    if(!supported) {
      search.oninput=()=>{batchSearch=search.value;renderAllChatsList();};
      controlsBar.appendChild(button(L('Reexaminar','Rescan'),()=>loadAllChatsList(false)));
      renderAllChatsList();return;
    }
    const bar=el('div','ai-ce-actions');
    const modes=el('div','ai-ce-modes');
    modes.setAttribute('role','group');modes.setAttribute('aria-label',L('Conversas a baixar','Chats to download'));
    const recent=button(L('Últimos','Latest'),()=>{batchMode='recent';refresh();num.focus();num.select();scheduleRecent();});
    const num=el('input','ai-ce-qty');
    num.type='number';num.min='1';num.value=String(latestCount);num.disabled=busy;
    num.setAttribute('aria-label',L('Quantidade de chats recentes','Number of recent chats'));
    const pair=el('div','ai-ce-pair');pair.append(recent,num);
    const all=button(L('Todos','All'),()=>{batchMode='all';refresh();findBatch(Infinity);});
    all.title=L('Carregar e selecionar todos os chats do filtro','Load and select all matching chats');
    const manual=button(L('Manual','Manual'),()=>{cancelLookup();batchMode='manual';refresh();});
    modes.append(pair,all,manual);
    manual.title=L('Ajuste a seleção marcando ou desmarcando conversas.','Check or uncheck individual chats.');
    recent.title=L('Selecionar até a quantidade indicada, em ordem de recência.','Select up to this many recent chats.');
    const reset=button(L('Limpar','Clear'),()=>{cancelLookup();selectedChatIds.clear();batchMode='manual';refresh();},'ai-ce-reset');
    const options=el('div','ai-ce-download');
    const contents=contentOptions(true,busy,()=>refresh());
    function setting(name,values,selected,change){
      const box=el('label','ai-ce-field');
      box.appendChild(el('span','',name));
      const sel=el('select','ai-ce-select');sel.disabled=busy;
      sel.setAttribute('aria-label',name);
      for(const [value,text] of values){
        const opt=el('option','',text);opt.value=value;opt.selected=value===selected;sel.appendChild(opt);
      }
      sel.onchange=()=>change(sel.value);
      box.appendChild(sel);return box;
    }
    const yaml=yamlControl(busy);yaml.hidden=batchFormat!=='md';
    const format=setting(L('Formato','Format'),formats.map(v=>[v,v.toUpperCase()]),batchFormat,v=>{batchFormat=v;yaml.hidden=v!=='md';});
    const layout=setting(L('Arquivos','Files'),[['one',L('Tudo junto','Single file')],['many',L('Um por chat (ZIP)','One per chat (ZIP)')]],splitFiles?'many':'one',v=>{splitFiles=v==='many';});
    format.title=L('Escolha MD, TXT, PDF, JSON ou HTML.','Choose MD, TXT, PDF, JSON or HTML.');
    layout.title=L('Um arquivo com toda a seleção ou um ZIP com um arquivo por chat.','One file for the selection or a ZIP with one file per chat.');
    const download=button('',downloadBatch,'ai-ce-btn-primary');
    const stop=button(L('Parar','Stop'),()=>{
      batchStopRequested=true;closeGemSession();
      stop.disabled=true;stop.textContent=L('Parando…','Stopping…');
    },'ai-ce-btn-danger');
    stop.disabled=false;
    contents.appendChild(yaml);options.append(contents,format,layout,busy?stop:download);
    controlsBar.append(modes,reset);

    bar.appendChild(options);
    if(platform.id==='gemini') {
      const notice=el('div','ai-ce-note',L(
        'Uma janela pequena vai abrir, passar pelos chats e fechar sozinha: o Gemini só mostra um chat quando ele está na tela. Deixe a janela e esta aba abertas. Se o Google pedir verificação, conclua na janela pequena.',
        'A small window will open, go through the chats and close by itself: Gemini only loads a chat that is on screen. Keep that window and this tab open. If Google asks for verification, complete it in the small window.'));
      notice.setAttribute('role','note');bar.appendChild(notice);
    }
    controlsBar.appendChild(bar);
    function refresh(redraw=true) {
      const valid=Number.isSafeInteger(Number(num.value)) && Number(num.value)>0;
      if(batchMode==='recent' && !valid) selectedChatIds.clear();
      else if(!busy) previewBatch();
      pair.classList.toggle('active',batchMode==='recent');
      for(const [b,key] of [[recent,'recent'],[all,'all'],[manual,'manual']]) b.setAttribute('aria-pressed',String(batchMode===key));
      reset.hidden=batchMode!=='manual' || !selectedChatIds.size;
      const count=selectedChatIds.size;
      download.title=L('Baixa apenas os chats marcados. Mantenha esta aba aberta até terminar.','Only checked chats are downloaded. Keep this tab open until finished.');
      if(!busy && !redraw && batchMode==='recent' && count<latestCount && count && !batchStatus.includes('(.') && !batchStatus.includes('Falha') && !batchStatus.includes('error')) {
        download.title=L('Selecionados ','Selected ')+count+L(' de até ',' of up to ')+latestCount;
      }
      download.textContent=L('Baixar ','Download ')+count+(count===1?' chat':' chats');
      download.disabled=busy || !count || (!includeUser && !includeAssistant) || (batchMode==='recent' && !valid);
      if(redraw) {
        batchStatus=(!includeUser && !includeAssistant)?L('Selecione Você ou IA.','Select You or AI.'):L('Marque ou desmarque chats antes de baixar.','Check or uncheck chats before downloading.');
        renderAllChatsList();
      }
    }
    function scheduleRecent(){
      cancelLookup();
      if(batchMode==='recent' && getFilteredChats().length<latestCount && Number.isSafeInteger(+num.value) && +num.value>0 && !busy && (platform.id==='gemini' || (platform.id==='chatgpt'&&!gptDone))){
        batchStatus=L('Buscando até ','Looking for up to ')+latestCount+' chats…';defaultHelpText();
        searchTimer=setTimeout(()=>findBatch(latestCount),650);
      }
    }
    num.oninput=()=>{batchMode='recent';if(Number.isSafeInteger(+num.value)&&+num.value>0)latestCount=+num.value;refresh();scheduleRecent();};
    num.onfocus=()=>{if(batchMode!=='recent'){batchMode='recent';refresh();scheduleRecent();}};
    num.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();cancelLookup();if(+num.value>0 && getFilteredChats().length<latestCount)findBatch(latestCount);}};
    search.oninput=()=>{cancelLookup();batchSearch=search.value;refresh();};
    refresh(false);renderAllChatsList();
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
        cb.disabled=isBatchExporting || isLoadingChats;
        cb.type = 'checkbox';
        cb.checked = isChecked;
        cb.setAttribute('aria-label',c.title);
        cb.onclick = (e) => e.stopPropagation();
        cb.onchange = () => {
          cancelLookup();batchMode='manual';
          if (cb.checked) selectedChatIds.add(c.id);
          else selectedChatIds.delete(c.id);
          const y=bodyArea.scrollTop;renderAllTab();bodyArea.scrollTop=y;
        };
        row.appendChild(cb);
        row.onclick = () => {
          if (isBatchExporting || isLoadingChats) return;
          cancelLookup();batchMode='manual';
          if (selectedChatIds.has(c.id)) selectedChatIds.delete(c.id);
          else selectedChatIds.add(c.id);
          const y=bodyArea.scrollTop;renderAllTab();bodyArea.scrollTop=y;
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
    cancelLookup();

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
  let loadSeq = 0;
  async function loadCurrentChat() {
    const mySeq = ++loadSeq;
    isLoadingCurrent = true;
    renderCurrentMessages();
    try {
      const fresh = await extractCurrentConversation();
      if (mySeq !== loadSeq) return; // a newer load started; let it win
      convData = fresh;
    } catch (err) {
      if (mySeq !== loadSeq) return;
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
      if (mySeq === loadSeq) {
        isLoadingCurrent = false;
        renderCurrentMessages();
      }
    }
  }

  // True when the host page is showing a dark theme (class/attribute hints, then background luminance, then OS setting).
  function pageIsDark() {
    try {
      const root = document.documentElement;
      const hint = ((root.className || '') + ' ' + (root.getAttribute('data-theme') || '') + ' ' + (root.getAttribute('data-mode') || '') + ' ' + ((document.body && document.body.className) || '')).toLowerCase();
      if (/\bdark\b/.test(hint)) return true;
      if (/\blight\b/.test(hint)) return false;
      for (const node of [document.body, root]) {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(getComputedStyle(node).backgroundColor || '');
        if (m && (m[4] === undefined || parseFloat(m[4]) > 0.5)) {
          return (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) < 128;
        }
      }
      return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch (_) {
      return false;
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
    modal.setAttribute('aria-labelledby', 'ai-ce-title');
    modal.tabIndex = -1;

    const header = el('div', 'ai-ce-header');
    const headLeft = el('div', 'ai-ce-head-left');
    const platform = detectPlatform();
    badgeEl = el('span', 'ai-ce-badge', platform.name);
    badgeEl.style.background = platform.color;
    titleEl = el('h2', 'ai-ce-title', 'AI Chat Exporter');
    titleEl.id = 'ai-ce-title';
    headLeft.append(badgeEl, titleEl);

    const tabs = el('div', 'ai-ce-tabs');
    tabCurrentBtn = el('button', 'ai-ce-tab active', t('ai_tab_current'));
    tabCurrentBtn.type = 'button';
    tabCurrentBtn.onclick = () => {
      switchTab('current');
      if (!isLoadingCurrent && (!convData || convData.url !== location.href)) loadCurrentChat();
    };

    tabAllBtn = el('button', 'ai-ce-tab ai-ce-tab-batch', gemText('Vários chats','Multiple chats'));
    tabAllBtn.type = 'button';
    tabAllBtn.title = gemText('Baixe os últimos chats, todos ou uma seleção.','Download recent chats, all chats or a selection.');
    tabAllBtn.onclick = () => switchTab('all');
    tabs.append(tabCurrentBtn, tabAllBtn);

    const closeBtn = el('button', 'ai-ce-close', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', gemText('Fechar', 'Close'));
    closeBtn.onclick = () => closeModal();

    header.append(headLeft,tabs,closeBtn);

    controlsBar = el('div', 'ai-ce-bar');
    helpStrip = el('div', 'ai-ce-help-strip');
    bodyArea = el('div', 'ai-ce-body');
    footerArea = el('div', 'ai-ce-footer');

    modal.append(header, controlsBar, helpStrip, bodyArea, footerArea);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    // Esc closes (unless it is dismissing an open dropdown); Tab stays inside the dialog.
    document.addEventListener('keydown', (e) => {
      if (!modal.isConnected || !backdrop.classList.contains('ai-ce-open')) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.stopPropagation();
        closeModal();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusables = Array.from(modal.querySelectorAll('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
        .filter((n) => !n.disabled && !n.hidden && n.getClientRects().length);
      if (!focusables.length) { e.preventDefault(); modal.focus(); return; }
      const first = focusables[0], last = focusables[focusables.length - 1];
      const active = backdrop.contains(document.activeElement) ? document.activeElement : null;
      if (!active || (e.shiftKey && (active === first || active === modal))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    }, true);

    renderFooter();
  }

  // Shows the dialog on the requested tab.
  let prevFocus = null;
  function openModal(initialTab = 'current') {
    buildModal();
    if (!backdrop.classList.contains('ai-ce-open')) prevFocus = document.activeElement;
    backdrop.dataset.theme = pageIsDark() ? 'dark' : 'light';
    backdrop.classList.add('ai-ce-open');
    const dlg = document.getElementById('ai-ce-modal');
    if (dlg) dlg.focus({ preventScroll: true });
    if(isBatchExporting || isLoadingChats) initialTab='all';
    switchTab(initialTab);
    if (initialTab === 'current') {
      loadCurrentChat();
    }
  }

  // Hides the dialog (the Escape key does the same).
  function closeModal() {
    cancelLookup();

    if (backdrop && backdrop.classList.contains('ai-ce-open')) {
      backdrop.classList.remove('ai-ce-open');
      try { if (prevFocus && prevFocus.isConnected) prevFocus.focus({ preventScroll: true }); } catch (_) {}
      prevFocus = null;
    }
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
      if (!trigger && menu.closest('nav, aside')) return;
      const rows = Array.from(menu.querySelectorAll('[role="menuitem"]'));
      const looksRight = rows.length
        ? rows.some((r) => /\b(share|rename|archive|delete|pin|compartilhar|renomear|arquivar|excluir|fixar)\b/i.test(r.textContent || ''))
        : /(share|rename|archive|delete|pin|compartilhar|renomear|arquivar|excluir|fixar)/i.test(menu.textContent || '');
      if (!looksRight) return;
      const item = el('button', 'ai-ce-menu-item');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.append(el('span', '', t('ai_export_chat')), el('span', 'ai-ce-menu-tag', 'MD · TXT · PDF · HTML'));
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
  // Sites sometimes rebuild the whole page and sweep our pieces away with it. Put back what is missing.
  function stayOnPage() {
    injectStyles();
    for (const node of [launcher, backdrop]) if (node && !node.isConnected) document.body.appendChild(node);
  }

  function syncPlacement() {
    if (document.hidden) return;
    stayOnPage();
    if(btnHidden || btnOff || detectPlatform().id === 'unknown') {
      launcher?.classList.toggle('ai-ce-visible', btnHidden && !btnOff && detectPlatform().id !== 'unknown');
      return;
    }
    const headerOk = mountHeaderExportButton();
    const top=document.getElementById('ai-ce-header-btn');
    if(top && !document.getElementById('ai-ce-site-hide')) {
      const hide=el('button','','›');
      hide.id='ai-ce-site-hide';hide.type='button';
      hide.title=gemText('Reduzir o botão','Shrink the button');
      hide.setAttribute('aria-label',hide.title);
      hide.onclick=e=>{e.stopPropagation();setLauncher(true);};
      top.after(hide);
    }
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
      if (!msg || msg.type !== 'SAUDALABS_AI_OPEN') return false;
      openModal('current');
      sendResponse({ opened: true });
      return false;
    });
  }

  // Another language was chosen: take our pieces down and build them again in it.
  function changeLanguage() {
    if (!launcher || isBatchExporting) return;
    const wasOpen = backdrop && backdrop.classList.contains('ai-ce-open');
    if (backdrop) backdrop.remove();
    backdrop = null;
    for (const id of ['ai-ce-site-hide', 'ai-ce-header-btn', 'ai-ce-sidebar-btn']) document.getElementById(id)?.remove();
    renderLauncher();
    syncPlacement();
    if (wasOpen) openModal(activeTab);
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
    globalThis.SAUDALABS_I18N.onChange(changeLanguage);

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
