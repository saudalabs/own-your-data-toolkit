// Reads many Gemini chats in a row. Gemini only draws a chat that is on screen, so background tabs
// come back empty. Instead, ONE small window walks through the chats and closes at the end.
(() => {
  const ext = typeof browser !== 'undefined' ? browser : chrome;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const CHAT_PATH = /^\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+|notebook\/[\w-]+)\/[\w-]+\/?$/;

  // The same chat may appear with or without the account number (/u/0/) in its address.
  const sameChat = (a, b) => {
    const clean = (raw) => {
      try {
        const u = new URL(raw);
        return u.origin + u.pathname.replace(/^\/u\/\d+/, '').replace(/\/$/, '');
      } catch (_) { return String(raw || ''); }
    };
    return clean(a) === clean(b);
  };

  ext.runtime.onConnect.addListener((port) => {
    if (port.name !== 'sauda-gemini-batch' || !port.sender?.tab || !port.sender.url?.startsWith('https://gemini.google.com/')) return;
    let stopped = false;
    let tabId = null;
    let queue = Promise.resolve();
    const send = (data) => { if (!stopped) port.postMessage(data); };

    function closeWindow() {
      const id = tabId;
      tabId = null;
      if (id != null) ext.tabs.remove(id).catch(() => {});
    }
    // Finished, stopped, or the original tab was closed: the small window goes away too.
    port.onDisconnect.addListener(() => { stopped = true; closeWindow(); });

    // Shows a chat in the small window, opening it the first time (or again, if someone closed it).
    async function show(url) {
      if (tabId != null) {
        try { await ext.tabs.update(tabId, { url }); return; } catch (_) { tabId = null; }
      }
      const win = await ext.windows.create({ type: 'popup', width: 860, height: 690, url });
      tabId = win?.tabs?.[0]?.id ?? (win?.id != null ? (await ext.tabs.query({ windowId: win.id }))?.[0]?.id : null) ?? null;
      if (tabId == null) throw Error('window');
      if (stopped) closeWindow();
    }

    // Asks the page again and again until the whole chat is there.
    async function read(job) {
      let end = Date.now() + 25000;
      let warned = false;
      let reason = 'connection';
      while (!stopped && Date.now() < end) {
        let result = null;
        try {
          result = await Promise.race([
            ext.tabs.sendMessage(tabId, { type: 'SAUDA_GEMINI_READ', url: job.url, helper: true, withThinking: !!job.withThinking }, { frameId: 0 }),
            sleep(2200).then(() => null),
          ]);
        } catch (_) {}
        if (result?.messages?.length && sameChat(result.url, job.url)) return result;
        if (result?.error) return result;
        if (result?.wait === 'verification' && !warned) {
          warned = true;
          end = Date.now() + 90000;
          send({ progress: 'verification', key: job.key });
        }
        if (result?.wait) reason = result.wait;
        await sleep(340);
      }
      return { error: reason };
    }

    port.onMessage.addListener((job) => {
      queue = queue.then(async () => {
        if (stopped) return;
        const u = new URL(job.url);
        if (u.origin !== 'https://gemini.google.com' || u.username || u.password || !CHAT_PATH.test(u.pathname)) throw Error('URL');
        send({ progress: 'reading', key: job.key });
        await show(job.url);
        send({ ...(await read(job)), key: job.key });
      }).catch(() => send({ error: 'window', key: job.key }));
    });
  });
})();
