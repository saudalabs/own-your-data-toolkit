// Background brain of the capture: it asks the page to scroll, takes a screenshot per
// step, and hands the pile of frames to the editor tab. No servers, no accounts, no drama.
// Chrome loads one file only, so it asks for the language files here. Firefox lists them in the manifest.
if (typeof importScripts === 'function' && !globalThis.SAUDALABS_I18N) importScripts('textos.js', 'idioma.js');

(() => {
  'use strict';

  // Firefox says `browser`, Chrome says `chrome`; we politely answer to both.
  const api = typeof browser !== 'undefined' ? browser : chrome;
  const actionApi = api.browserAction || api.action;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return globalThis.SAUDALABS_I18N.getMessage(key, values.map(String)) || key;
  }

  // Canvas safety rails: browsers crash or silently give up on huge canvases, so we cap the
  // side length and the total pixel count. Measured in device pixels, because that is what bites.
  const MAX_CANVAS_SIDE_PX = 32000;
  const MAX_CANVAS_AREA_PX = 100000000;
  // A page longer than one canvas becomes several images, each in its own editor tab.
  const MAX_PARTS = 4;
  const MAX_STEPS = 220; // screens; an endless feed has to end somewhere
  // Backup copy in extension storage (only where the browser grants it): captures bigger than this stay in memory only.
  const STORAGE_PAYLOAD_MAX_BYTES = 400 * 1024 * 1024;
  // Never wait forever for a page: a frozen or navigating tab must not wedge the capture.
  const MESSAGE_TIMEOUT_MS = 20000;
  const STORAGE_INDEX_KEY = 'fpc_capidx';
  // captureVisibleTab is rate limited (about 2 calls per second);
  // 560 ms keeps us just under the bouncer's radar.
  const CAPTURE_MIN_INTERVAL_MS = 560;
  // How long a finished capture may wait for its editor tab before we forget it ever happened.
  const CAPTURE_TTL_MS = 15 * 60 * 1000;

  // Finished captures waiting for the editor to pick them up (id -> payload). Lives in memory only.
  const pendingCaptures = new Map();
  let lastCaptureTs = 0;

  // Tiny promise-flavoured nap.
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Pages we are not allowed to touch (browser internals, extension stores). Asking nicely does not help.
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

  // Shows progress such as 3/12 on the toolbar icon. Failing silently is fine: it is only decoration.
  function setBadge(text) {
    if (!actionApi || !actionApi.setBadgeText) return;
    try {
      actionApi.setBadgeText({ text: text || '' });
      if (text && actionApi.setBadgeBackgroundColor) {
        actionApi.setBadgeBackgroundColor({ color: '#0284c7' });
      }
    } catch (_) {}
  }

  // The next few call* helpers wrap callback-style and promise-style APIs in one promise,
  // so the same code runs in Chrome and Firefox without anyone getting hurt.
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
      const timer = setTimeout(() => reject(new Error(t('fpc_errPageTimeout'))), MESSAGE_TIMEOUT_MS);
      const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
      resolve = done(resolve);
      reject = done(reject);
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

  // Injects the page-side helper, using whichever scripting API this browser prefers.
  function injectHelperScript(tabId) {
    if (api.scripting && api.scripting.executeScript) {
      return api.scripting.executeScript({
        target: { tabId },
        files: ['textos.js', 'idioma.js', 'capture-helper.js'],
      });
    }
    const inject = (file) => new Promise((resolve, reject) => {
      try {
        const res = api.tabs.executeScript(tabId, { file }, (out) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(out);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
    return inject('textos.js').then(() => inject('idioma.js')).then(() => inject('capture-helper.js'));
  }

  // Ping first, inject only if nobody answers: the helper guards itself, but why make it do extra work.
  async function ensureHelperInjected(tabId) {
    try {
      const ping = await callTabsSendMessage(tabId, { type: 'SAUDALABS_FPC_PING' });
      if (ping && ping.ok) return;
    } catch (_) {}
    await injectHelperScript(tabId);
  }

  // One raw screenshot of the visible tab, as a PNG data URL.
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

  // Screenshot with manners: waits for the rate-limit window and retries a couple of times
  // when the browser complains about quota.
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
    throw new Error(t('fpc_errCaptureTab'));
  }

  // True while this tab is still the one the user is looking at in its window. captureVisibleTab shoots
  // whatever tab is in front, so we check before AND after each shot and throw away frames of other tabs.
  async function isTabInFront(tab) {
    try {
      const cur = await callTabsGet(tab.id);
      return Boolean(cur && cur.active);
    } catch (_) {
      return false;
    }
  }

  // One screenshot that is guaranteed to show `tab`; null when the user switched away (frame discarded).
  async function captureTabFrame(tab) {
    if (!(await isTabInFront(tab))) return null;
    const dataUrl = await captureVisiblePaced(tab.windowId);
    if (!(await isTabInFront(tab))) return null;
    return dataUrl;
  }

  // Tallest canvas (in device pixels) we are willing to build for a page this wide.
  function computeMaxCanvasHeightPx(viewportW, dpr) {
    const widthPx = Math.max(1, Math.round(viewportW * dpr));
    return Math.min(MAX_CANVAS_SIDE_PX, Math.floor(MAX_CANVAS_AREA_PX / widthPx));
  }

  // Sums the data-URL lengths instead of stringifying tens of MB just to measure them.
  function estimatePayloadBytes(payload) {
    let total = 0;
    for (const frame of payload.frames || []) {
      total += frame && frame.dataUrl ? frame.dataUrl.length : 0;
    }
    return total;
  }

  // Storage layout: one small index (id -> {t: createdAt, n: frameCount}), one header per capture
  // (fpc_cap_<id>) and one key per frame (fpc_cap_<id>_f<i>), so no single write is huge.
  // Writes to the index run one after another.
  let storageQueue = Promise.resolve();
  function withStorageLock(fn) {
    storageQueue = storageQueue.then(fn, fn);
    return storageQueue;
  }

  function storageKeysFor(id, frameCount) {
    const keys = [`fpc_cap_${id}`];
    for (let i = 0; i < frameCount; i += 1) keys.push(`fpc_cap_${id}_f${i}`);
    return keys;
  }

  // Drops stored copies older than the TTL (and anything left by older versions, which kept whole
  // captures in single keys), so screenshots never linger on disk.
  function purgeStoredCaptures(removeAll = false) {
    if (!api.storage || !api.storage.local) return Promise.resolve();
    return withStorageLock(async () => {
      try {
        const store = api.storage.local;
        const data = await store.get([STORAGE_INDEX_KEY, 'fpc_legacy_purged']);
        const index = (data && data[STORAGE_INDEX_KEY]) || {};
        const doomed = [];
        if (!data.fpc_legacy_purged) {
          const all = await store.get(null);
          for (const key of Object.keys(all || {})) {
            if (key.startsWith('fpc_cap_')) doomed.push(key);
          }
          await store.set({ fpc_legacy_purged: true });
        }
        const now = Date.now();
        for (const [id, info] of Object.entries(index)) {
          if (removeAll || !info || typeof info.t !== 'number' || now - info.t > CAPTURE_TTL_MS) {
            doomed.push(...storageKeysFor(id, (info && info.n) || 0));
            delete index[id];
          }
        }
        if (doomed.length > 0) await store.remove(doomed);
        await store.set({ [STORAGE_INDEX_KEY]: index });
      } catch (_) {}
    });
  }

  // Keeps at most five captures and forgets each after its TTL, so memory does not
  // turn into a hoarder's attic.
  // Entries are NOT removed when the editor reads them: a reload (F5) should still work.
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
    setTimeout(() => pendingCaptures.delete(payload.id), CAPTURE_TTL_MS);
  }

  // Writes the backup copy (header plus one key per frame). Runs after the editor tab is opened, so the
  // user never waits for the disk; on any failure the partial copy is removed again.
  function persistPayload(payload) {
    if (!api.storage || !api.storage.local) return Promise.resolve();
    if (estimatePayloadBytes(payload) > STORAGE_PAYLOAD_MAX_BYTES) return Promise.resolve();
    return withStorageLock(async () => {
      const frames = payload.frames || [];
      const keys = storageKeysFor(payload.id, frames.length);
      try {
        const head = { ...payload, frames: frames.map(({ actualX, actualY }) => ({ actualX, actualY })) };
        const items = { [keys[0]]: head };
        frames.forEach((f, i) => { items[keys[i + 1]] = f.dataUrl; });
        await api.storage.local.set(items);
        const data = await api.storage.local.get(STORAGE_INDEX_KEY);
        const index = (data && data[STORAGE_INDEX_KEY]) || {};
        index[payload.id] = { t: payload.createdAt, n: frames.length };
        await api.storage.local.set({ [STORAGE_INDEX_KEY]: index });
      } catch (_) {
        try { await api.storage.local.remove(keys); } catch (_e) {}
      }
    });
  }

  // Stores the capture, opens the editor tab and points it at the capture id.
  async function openEditorWithPayload(payload) {
    storePayload(payload);
    const url = `${api.runtime.getURL('editor.html')}?id=${encodeURIComponent(payload.id)}`;
    const opened = callTabsCreate({ url });
    purgeStoredCaptures().then(() => persistPayload(payload));
    await opened;
  }

  // The tab we were asked about, or else whatever the user is looking at right now.
  async function resolveTargetTab(tabId) {
    if (tabId) return await callTabsGet(tabId);
    const tabs = await callTabsQuery({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) throw new Error(t('fpc_errNoActiveTab'));
    return tabs[0];
  }

  // Visible-area mode: one screenshot, no scrolling, no suspense.
  async function captureVisibleArea(tab) {
    const dataUrl = await captureTabFrame(tab);
    if (!dataUrl) throw new Error(t('fpc_errTabSwitched'));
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

  // Full-page mode: measure the page, scroll down one screen at a time, screenshot each stop.
  // When lockHeight is true ('loaded' mode for infinite-scroll feeds like X/Twitter), initialHeight
  // is locked before scrolling begins so dynamic appends never turn the capture into an endless loop.
  async function captureFullPage(tab, { lockHeight = false } = {}) {
    if (isRestrictedUrl(tab.url)) {
      throw new Error(t('fpc_errRestrictedFull'));
    }

    await ensureHelperInjected(tab.id);
    const metricsRes = await callTabsSendMessage(tab.id, { type: 'SAUDALABS_FPC_GET_METRICS' });
    if (!metricsRes || !metricsRes.ok || !metricsRes.metrics) {
      throw new Error(t('fpc_errMetrics'));
    }

    const m = metricsRes.metrics;
    const initialHeight = m.scrollHeight;
    const dpr = m.dpr || 1;
    // Visible content height per frame (excludes horizontal scrollbar).
    const stepH = Math.max(1, m.clientH || m.viewportH);
    const scroller = m.scroller || null; // inner panel that scrolls instead of the window (cropped out of each frame)
    const maxCanvasHeightPx = computeMaxCanvasHeightPx(scroller ? scroller.w : m.viewportW, dpr);
    const maxCssHeight = Math.max(m.viewportH, Math.floor(maxCanvasHeightPx / dpr));
    // 'loaded' stops at the height the page has now; 'full' follows the page while it keeps growing.
    // Anything beyond the limit is left out, and the editor says so (no silent haircuts).
    const limit = maxCssHeight * MAX_PARTS;
    let pageHeight = initialHeight;
    const goal = () => Math.min(pageHeight, limit);

    const frames = [];
    let switchedAway = false;
    let userCancelled = false;
    let prevActualY = -1;
    let y = 0;

    try {
      // The first frame hides only bottom bars (cookie banners);
      // later frames hide every fixed header, or it would repeat in each slice.
      for (let step = 0; step < MAX_STEPS; step += 1) {
        const estimatedSteps = Math.max(1, Math.ceil(goal() / stepH));
        const maxValidScrollY = Math.max(0, goal() - stepH);
        const targetY = Math.min(y, maxValidScrollY);

        setBadge(`${Math.min(step + 1, estimatedSteps)}/${estimatedSteps}`);

        // Browsers freeze a page the moment you leave its tab, so its answer may never come.
        // Watch the tab meanwhile, or the good frames would be lost to a timeout.
        let scrollRes;
        let waiting = true;
        const leftTab = (async () => {
          while (waiting) {
            await new Promise((r) => setTimeout(r, 300));
            if (waiting && !(await isTabInFront(tab))) return 'left';
          }
          return null;
        })();
        try {
          scrollRes = await Promise.race([leftTab, callTabsSendMessage(tab.id, {
            type: 'SAUDALABS_FPC_SCROLL_TO',
            x: 0,
            y: targetY,
            waitForMore: !lockHeight,
            hideFixed: step > 0,
            hideBottomFixed: step === 0 && estimatedSteps > 1,
          })]);
        } finally {
          waiting = false;
        }
        if (scrollRes === 'left') {
          switchedAway = true;
          break;
        }

        // User pressed Esc: stop cleanly and keep whatever frames we already captured.
        if (scrollRes && scrollRes.cancelled && frames.length > 0) {
          userCancelled = true;
          break;
        }

        if (!lockHeight && scrollRes && scrollRes.scrollHeight > pageHeight) pageHeight = scrollRes.scrollHeight;
        const actualY = scrollRes && typeof scrollRes.actualY === 'number' ? scrollRes.actualY : targetY;
        const actualX = scrollRes && typeof scrollRes.actualX === 'number' ? scrollRes.actualX : 0;

        // The page refused to scroll any further, so we have reached the bottom (or a very stubborn page).
        if (step > 0 && actualY <= prevActualY) {
          break;
        }
        prevActualY = actualY;

        const dataUrl = await captureTabFrame(tab);
        if (!dataUrl) {
          switchedAway = true; // the user left the tab: keep the good frames, drop this one
          break;
        }
        frames.push({ dataUrl, actualX, actualY });

        if (actualY + stepH >= goal() || (lockHeight && targetY >= maxValidScrollY)) {
          break;
        }
        y = actualY + stepH;
      }
    // Whatever happened above, put the page back the way we found it and clear the badge.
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

    if (frames.length === 0) throw new Error(t('fpc_errTabSwitched'));
    const lastFrame = frames[frames.length - 1];
    const finalHeight = Math.min(goal(), lastFrame.actualY + stepH);

    // Cut the pile of frames into images that fit in one canvas
    const parts = [];
    for (const frame of frames) {
      const part = parts[parts.length - 1];
      if (part && frame.actualY + stepH - part.top <= maxCssHeight) part.frames.push(frame);
      else parts.push({ top: frame.actualY, frames: [frame] });
    }
    const baseTitle = m.title || tab.title || 'full-page-capture';
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const end = isLast ? finalHeight : parts[i + 1].top;
      await openEditorWithPayload({
        id: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        mode: lockHeight ? 'loaded' : 'full',
        title: parts.length > 1 ? `${baseTitle} (${i + 1} of ${parts.length})` : baseTitle,
        url: m.url || tab.url || '',
        frames: part.frames.map((f) => ({ ...f, actualY: f.actualY - part.top })),
        meta: {
          scrollWidth: m.viewportW,
          scrollHeight: end - part.top,
          viewportW: m.viewportW,
          viewportH: m.viewportH,
          dpr,
          truncated: isLast && !switchedAway && !userCancelled && pageHeight > finalHeight + stepH / 2,
          scroller,
          notice: isLast && switchedAway ? 'switched' : (!scroller && !userCancelled && frames.length === 1 && initialHeight > stepH * 1.5 ? 'noScroll' : null),
          maxCanvasHeightPx,
        },
        createdAt: Date.now(),
      });
    }

    return { ok: true };
  }

  // Region mode, part 1: ask the page to draw the crosshair overlay.
  // The actual capture happens once the user lets go of the mouse.
  async function startRegionCapture(tab) {
    if (isRestrictedUrl(tab.url)) {
      throw new Error(t('fpc_errRestrictedRegion'));
    }
    await ensureHelperInjected(tab.id);
    await callTabsSendMessage(tab.id, { type: 'SAUDALABS_FPC_START_REGION' });
    return { ok: true };
  }

  // Region mode, part 2: the page reports the rectangle; we screenshot the tab and let the editor crop it.
  async function handleRegionSelected(rect, senderTab) {
    const tab = senderTab || (await resolveTargetTab(null));
    const dataUrl = await captureTabFrame(tab);
    if (!dataUrl) throw new Error(t('fpc_errTabSwitched'));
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

  // One capture at a time: an impatient second request gets a polite no instead of a race.
  let capturing = false;
  async function runCapture(mode, tabId, delayMs = 0) {
    if (capturing) throw new Error(t('fpc_errBusy'));
    capturing = true;
    try {
      // Optional countdown (popup checkbox) so hover menus and tooltips can be opened first.
      const wait = mode === 'region' ? 0 : Math.max(0, Math.min(10000, Number(delayMs) || 0));
      for (let left = Math.ceil(wait / 1000); left > 0; left -= 1) {
        setBadge(String(left));
        await sleep(1000);
      }
      if (wait > 0) setBadge('');
      const tab = await resolveTargetTab(tabId);
      if (mode === 'visible') return await captureVisibleArea(tab);
      if (mode === 'region') return await startRegionCapture(tab);
      if (mode === 'loaded') return await captureFullPage(tab, { lockHeight: true });
      if (mode === 'full') return await captureFullPage(tab, { lockHeight: false });
      throw new Error(t('fpc_errUnknownMode', mode));
    } finally {
      capturing = false;
    }
  }

  // ---------- Right-click menu and keyboard shortcuts ----------
  // Two ways to capture without hunting for the toolbar icon, and neither takes any room on the page.
  // Both count as a user gesture, so activeTab is still the only page access we need.
  const MODE_TITLES = { full: 'fpc_popFullTitle', loaded: 'fpc_popLoadedTitle', visible: 'fpc_popVisibleTitle', region: 'fpc_popRegionTitle' };
  const MENU_PAGES = ['http://*/*', 'https://*/*', 'file:///*'];
  let menuQueue = Promise.resolve();

  // The shortcuts as they are today (people can change them), so the menu teaches the right keys.
  function currentShortcuts() {
    return new Promise((resolve) => {
      if (!api.commands || !api.commands.getAll) return resolve({});
      api.commands.getAll((list) => resolve(Object.fromEntries((list || []).map((c) => [c.name, c.shortcut]))));
    });
  }

  // Redraws the menu from scratch. Calls wait in line, so two of them cannot create the same item twice.
  function buildMenu(visible) {
    const menus = api.contextMenus;
    if (!menus) return;
    menuQueue = menuQueue.then(async () => {
      const keys = await currentShortcuts();
      await new Promise((resolve) => menus.removeAll(() => resolve(void api.runtime.lastError)));
      if (!visible) return;
      const add = (item) => menus.create({ contexts: ['all'], documentUrlPatterns: MENU_PAGES, ...item }, () => void api.runtime.lastError);
      add({ id: 'fpc', title: t('fpc_menuTitle') });
      for (const [mode, title] of Object.entries(MODE_TITLES)) {
        const key = keys[`capture-${mode}`];
        add({ id: `fpc_${mode}`, parentId: 'fpc', title: key ? `${t(title)}  (${key})` : t(title) });
      }
    }).catch(() => {});
  }

  // No popup is open to show an error here, so the toolbar icon carries it for a few seconds.
  function flagProblem(text) {
    const info = api.runtime.getManifest();
    const normal = (info.action || info.browser_action).default_title;
    setBadge('!');
    actionApi.setTitle({ title: `${normal}\n⚠ ${text}` });
    setTimeout(() => {
      setBadge('');
      actionApi.setTitle({ title: normal });
    }, 8000);
  }

  // Menu and shortcuts end up here. Inside the toolkit, the module may be switched off: then we stay quiet.
  async function captureFromGesture(mode, tab) {
    if (!MODE_TITLES[mode]) return;
    const allowed = globalThis.SAUDALABS_FPC_ALLOWED;
    if (allowed && !(await allowed())) return;
    try {
      await runCapture(mode, tab && tab.id);
    } catch (err) {
      flagProblem(err && err.message ? err.message : String(err));
    }
  }

  if (api.contextMenus) {
    api.contextMenus.onClicked.addListener((info, tab) => {
      captureFromGesture(String(info.menuItemId).replace('fpc_', ''), tab);
    });
  }
  if (api.commands) {
    api.commands.onCommand.addListener((command, tab) => {
      captureFromGesture(command.replace('capture-', ''), tab);
    });
  }
  // Old screenshots must not linger: purge whenever the background wakes up, and at browser start.
  purgeStoredCaptures();
  if (api.runtime.onStartup) api.runtime.onStartup.addListener(() => purgeStoredCaptures());

  // On our own we always show the menu; the toolkit decides for itself (its module can be off).
  globalThis.SAUDALABS_FPC_MENU = buildMenu;
  if (!globalThis.SAUDALABS_TOOLKIT_MODULES) {
    buildMenu(true);
    globalThis.SAUDALABS_I18N.onChange(() => buildMenu(true));
  }

  // Message desk: capture requests from the popup, the selected region from the page,
  // and the editor asking for its capture (header first, then each frame on its own).
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return undefined;

    if (msg.type === 'SAUDALABS_FPC_CAPTURE' && msg.delayMs > 0 && msg.mode !== 'region') {
      // With a countdown the popup closes right away, so errors are shown on the toolbar icon instead.
      sendResponse({ ok: true, scheduled: true });
      runCapture(msg.mode, msg.tabId, msg.delayMs).catch((err) => flagProblem(err && err.message ? err.message : String(err)));
      return false;
    }

    if (msg.type === 'SAUDALABS_FPC_CAPTURE') {
      runCapture(msg.mode, msg.tabId)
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
        sendResponse({ ok: false, error: t('fpc_errExpired') });
        return false;
      }
      // Frames travel one by one (GET_FRAME): a whole capture can exceed the 64 MiB message limit.
      const frames = payload.frames.map(({ actualX, actualY }) => ({ actualX, actualY }));
      sendResponse({ ok: true, payload: { ...payload, frames }, frameCount: frames.length });
      return false;
    }

    // One frame per message keeps every reply far below the browser's message size limit.
    if (msg.type === 'SAUDALABS_FPC_GET_FRAME') {
      const payload = pendingCaptures.get(msg.id);
      const frame = payload && payload.frames[msg.index];
      if (!frame) {
        sendResponse({ ok: false, error: t('fpc_errExpired') });
        return false;
      }
      sendResponse({ ok: true, dataUrl: frame.dataUrl });
      return false;
    }

    return undefined;
  });

  // If you are reading this, you have outlasted a scroll loop, a rate limiter and a message size limit. Well scrolled!
})();
