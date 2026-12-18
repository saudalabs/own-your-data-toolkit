(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const actionApi = api.browserAction || api.action;

  const MAX_CANVAS_HEIGHT_PX = 16000;
  const CAPTURE_MIN_INTERVAL_MS = 560;
  const CAPTURE_TTL_MS = 15 * 60 * 1000;

  const pendingCaptures = new Map();
  let lastCaptureTs = 0;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isRestrictedUrl(url) {
    if (!url || typeof url !== 'string') return true;
    const lower = url.toLowerCase();
    return (
      lower.startsWith('about:') ||
      lower.startsWith('chrome:') ||
      lower.startsWith('chrome-extension:') ||
      lower.startsWith('moz-extension:') ||
      lower.startsWith('edge:') ||
      lower.startsWith('view-source:') ||
      lower.startsWith('https://addons.mozilla.org') ||
      lower.startsWith('https://chromewebstore.google.com')
    );
  }

  function setBadge(text) {
    if (!actionApi || !actionApi.setBadgeText) return;
    try {
      actionApi.setBadgeText({ text: text || '' });
      if (text && actionApi.setBadgeBackgroundColor) {
        actionApi.setBadgeBackgroundColor({ color: '#0284c7' });
      }
    } catch (_) {}
  }

  function callTabsQuery(queryInfo) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.query(queryInfo, (tabs) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(tabs);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function callTabsGet(tabId) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.get(tabId, (tab) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(tab);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function callTabsSendMessage(tabId, message) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.sendMessage(tabId, message, (reply) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(reply);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function callTabsCreate(createProperties) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.create(createProperties, (tab) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(tab);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function injectHelperScript(tabId) {
    if (api.scripting && api.scripting.executeScript) {
      return api.scripting.executeScript({
        target: { tabId },
        files: ['capture-helper.js'],
      });
    }
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.executeScript(tabId, { file: 'capture-helper.js' }, (out) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(out);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  async function ensureHelperInjected(tabId) {
    try {
      const ping = await callTabsSendMessage(tabId, { type: 'SAUDALABS_FPC_PING' });
      if (ping && ping.ok) return;
    } catch (_) {}
    await injectHelperScript(tabId);
  }

  function captureVisibleRaw(windowId) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(dataUrl);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  async function captureVisiblePaced(windowId) {
    const elapsed = Date.now() - lastCaptureTs;
    if (elapsed < CAPTURE_MIN_INTERVAL_MS) {
      await sleep(CAPTURE_MIN_INTERVAL_MS - elapsed);
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const dataUrl = await captureVisibleRaw(windowId);
        lastCaptureTs = Date.now();
        return dataUrl;
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        if (attempt < 2 && /quota|MAX_CAPTURE_VISIBLE_TAB/i.test(msg)) {
          await sleep(680);
          continue;
        }
        throw err;
      }
    }
    throw new Error('Could not capture visible tab');
  }

  function storePayload(payload) {
    const now = Date.now();
    for (const [key, item] of pendingCaptures.entries()) {
      if (now - item.createdAt > CAPTURE_TTL_MS) {
        pendingCaptures.delete(key);
      }
    }
    while (pendingCaptures.size >= 5) {
      const firstKey = pendingCaptures.keys().next().value;
      pendingCaptures.delete(firstKey);
    }
    pendingCaptures.set(payload.id, payload);
  }

  async function openEditorWithPayload(payload) {
    storePayload(payload);
    if (api.storage && api.storage.local) {
      try {
        const serialized = JSON.stringify(payload);
        if (serialized.length < 4 * 1024 * 1024) {
          await api.storage.local.set({ [`fpc_cap_${payload.id}`]: payload });
        }
      } catch (_) {}
    }
    const url = `${api.runtime.getURL('editor.html')}?id=${encodeURIComponent(payload.id)}`;
    await callTabsCreate({ url });
  }

  async function resolveTargetTab(tabId) {
    if (tabId) return await callTabsGet(tabId);
    const tabs = await callTabsQuery({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) throw new Error('No active browser tab found.');
    return tabs[0];
  }

  async function captureVisibleArea(tab) {
    const dataUrl = await captureVisiblePaced(tab.windowId);
    const id = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await openEditorWithPayload({
      id,
      mode: 'visible',
      title: tab.title || 'visible-capture',
      url: tab.url || '',
      frames: [{ dataUrl, actualX: 0, actualY: 0 }],
      meta: { truncated: false, dpr: 1 },
      createdAt: Date.now(),
    });
    return { ok: true };
  }

  async function captureFullPage(tab) {
    if (isRestrictedUrl(tab.url)) {
      throw new Error('Browser internal pages and extension stores cannot be scrolled/captured.');
    }

    await ensureHelperInjected(tab.id);
    const metricsRes = await callTabsSendMessage(tab.id, { type: 'SAUDALABS_FPC_GET_METRICS' });
    if (!metricsRes || !metricsRes.ok || !metricsRes.metrics) {
      throw new Error('Could not inspect page dimensions.');
    }

    const m = metricsRes.metrics;
    const dpr = m.dpr || 1;
    const maxCssHeight = Math.max(m.viewportH, Math.floor(MAX_CANVAS_HEIGHT_PX / dpr));
    const effectiveHeight = Math.min(m.scrollHeight, maxCssHeight);
    const truncated = m.scrollHeight > maxCssHeight;
    const estimatedSteps = Math.max(1, Math.ceil(effectiveHeight / Math.max(1, m.viewportH)));

    const frames = [];
    let prevActualY = -1;
    let y = 0;

    try {
      for (let step = 0; step < 80; step += 1) {
        const maxValidScrollY = Math.max(0, m.scrollHeight - m.viewportH);
        const targetY = Math.min(y, maxValidScrollY);

        setBadge(`${Math.min(step + 1, estimatedSteps)}/${estimatedSteps}`);

        const scrollRes = await callTabsSendMessage(tab.id, {
          type: 'SAUDALABS_FPC_SCROLL_TO',
          x: 0,
          y: targetY,
          hideFixed: step > 0,
        });

        const actualY = scrollRes && typeof scrollRes.actualY === 'number' ? scrollRes.actualY : targetY;
        const actualX = scrollRes && typeof scrollRes.actualX === 'number' ? scrollRes.actualX : 0;

        if (step > 0 && actualY <= prevActualY) {
          break;
        }
        prevActualY = actualY;

        const dataUrl = await captureVisiblePaced(tab.windowId);
        frames.push({ dataUrl, actualX, actualY });

        if (actualY + m.viewportH >= effectiveHeight) {
          break;
        }
        y = actualY + m.viewportH;
      }
    } finally {
      setBadge('');
      try {
        await callTabsSendMessage(tab.id, {
          type: 'SAUDALABS_FPC_RESTORE',
          origX: m.origX,
          origY: m.origY,
        });
      } catch (_) {}
    }

    const lastFrame = frames[frames.length - 1];
    const finalCssHeight = Math.min(
      effectiveHeight,
      lastFrame ? lastFrame.actualY + m.viewportH : effectiveHeight
    );

    const id = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await openEditorWithPayload({
      id,
      mode: 'full',
      title: m.title || tab.title || 'full-page-capture',
      url: m.url || tab.url || '',
      frames,
      meta: {
        scrollWidth: m.viewportW,
        scrollHeight: finalCssHeight,
        viewportW: m.viewportW,
        viewportH: m.viewportH,
        dpr,
        truncated,
        maxCanvasHeightPx: MAX_CANVAS_HEIGHT_PX,
      },
      createdAt: Date.now(),
    });

    return { ok: true };
  }

  async function startRegionCapture(tab) {
    if (isRestrictedUrl(tab.url)) {
      throw new Error('Cannot inject region selector on browser internal pages or stores.');
    }
    await ensureHelperInjected(tab.id);
    await callTabsSendMessage(tab.id, { type: 'SAUDALABS_FPC_START_REGION' });
    return { ok: true };
  }

  async function handleRegionSelected(rect, senderTab) {
    const tab = senderTab || (await resolveTargetTab(null));
    const dataUrl = await captureVisiblePaced(tab.windowId);
    const id = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await openEditorWithPayload({
      id,
      mode: 'region',
      title: rect.title || tab.title || 'region-capture',
      url: rect.url || tab.url || '',
      frames: [{ dataUrl, actualX: 0, actualY: 0 }],
      crop: rect,
      meta: {
        dpr: rect.dpr || 1,
        truncated: false,
      },
      createdAt: Date.now(),
    });
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return undefined;

    if (msg.type === 'SAUDALABS_FPC_CAPTURE') {
      (async () => {
        const tab = await resolveTargetTab(msg.tabId);
        if (msg.mode === 'visible') return await captureVisibleArea(tab);
        if (msg.mode === 'region') return await startRegionCapture(tab);
        if (msg.mode === 'full') return await captureFullPage(tab);
        throw new Error(`Unknown capture mode: ${msg.mode}`);
      })()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_FPC_REGION_SELECTED') {
      handleRegionSelected(msg.rect, sender && sender.tab ? sender.tab : null)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_FPC_GET_CAPTURE') {
      const payload = pendingCaptures.get(msg.id);
      if (!payload) {
        sendResponse({ ok: false, error: 'Capture expired or not found.' });
        return false;
      }
      sendResponse({ ok: true, payload });
      return false;
    }

    return undefined;
  });
})();
