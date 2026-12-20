// Service worker of the toolkit. importScripts pulls in the module list and the capture engine
// (capture-bg.js, a copy of the standalone background.js), so everything lives in one worker.
importScripts('modules-config.js', 'capture-bg.js');

(() => {
  'use strict';

  const api = typeof chrome !== 'undefined' ? chrome : browser;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return api.i18n.getMessage(key, values.map(String)) || key;
  }
  const MODULES = globalThis.SAUDALABS_TOOLKIT_MODULES || [];
  const urlMatches = globalThis.SAUDALABS_URL_MATCHES || (() => false);

  // Which modules are switched on lives in storage; PENDING_KEY remembers a module whose permission prompt is still open
  // (the popup may close before the answer arrives).
  const STORAGE_KEY = 'saudalabs_enabled_modules';
  const PENDING_KEY = 'saudalabs_pending_enable';

  // Reads the on/off map, tolerating an empty or corrupted value.
  async function getEnabledMap() {
    const data = await api.storage.local.get(STORAGE_KEY);
    const raw = data && data[STORAGE_KEY];
    const map = raw && typeof raw === 'object' ? { ...raw } : {};
    // Screenshots need no site permission, so that module is on from the start (until you switch it off).
    for (const mod of MODULES) if (mod.alwaysActiveTab && !(mod.key in map)) map[mod.key] = true;
    return map;
  }

  async function saveEnabledMap(map) {
    await api.storage.local.set({ [STORAGE_KEY]: map });
  }

  // True when the user has granted every host this module needs.
  async function hasOrigins(origins) {
    try {
      return await api.permissions.contains({ origins });
    } catch (_) {
      return false;
    }
  }

  // Syncs run one after another, so two quick toggles cannot trample each other's registrations.
  let syncChain = Promise.resolve();

  // Makes the registered content scripts match the on/off map. A module whose permission was
  // revoked in the meantime is switched off here, so the popup never lies about it.
  async function syncAllModulesInternal() {
    const enabledMap = await getEnabledMap();
    let mapChanged = false;

    const existing = await api.scripting.getRegisteredContentScripts();
    const existingIds = new Set(existing.map((s) => s.id));

    const toRegister = [];
    const toUnregister = [];

    for (const mod of MODULES) {
      const wantsEnabled = Boolean(enabledMap[mod.key]);
      if (mod.alwaysActiveTab) {
        continue;
      }
      const permitted = wantsEnabled ? await hasOrigins(mod.origins) : false;

      if (wantsEnabled && !permitted) {
        enabledMap[mod.key] = false;
        mapChanged = true;
      }

      if (wantsEnabled && permitted) {
        if (!existingIds.has(mod.scriptId)) {
          toRegister.push({
            id: mod.scriptId,
            js: [mod.file],
            matches: mod.matches,
            runAt: 'document_idle',
            persistAcrossSessions: true,
          });
        }
      } else if (existingIds.has(mod.scriptId)) {
        toUnregister.push(mod.scriptId);
      }
    }

    if (toUnregister.length > 0) {
      try {
        await api.scripting.unregisterContentScripts({ ids: toUnregister });
      } catch (_) {}
    }

    if (toRegister.length > 0) {
      await api.scripting.registerContentScripts(toRegister);
    }

    if (mapChanged) {
      await saveEnabledMap(enabledMap);
    }

    globalThis.SAUDALABS_FPC_MENU(Boolean(enabledMap.full_page_capture));
    return enabledMap;
  }

  // The capture engine asks this before answering a keyboard shortcut.
  globalThis.SAUDALABS_FPC_ALLOWED = async () => Boolean((await getEnabledMap()).full_page_capture);

  // Queues a sync behind the previous one (even a failed one).
  function syncAllModules() {
    syncChain = syncChain.then(syncAllModulesInternal, syncAllModulesInternal);
    return syncChain;
  }

  // Runs the module in a tab that is already open, since registered scripts only apply to pages loaded afterwards.
  async function injectIntoTabIfMatching(mod, tabId) {
    if (!tabId) return false;
    try {
      const tab = await api.tabs.get(tabId);
      if (!tab || !tab.url || !urlMatches(tab.url, mod.matches)) return false;
      await api.scripting.executeScript({
        target: { tabId },
        files: [mod.file],
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  // Turns a module on: needs its host permission first (the capture module needs none, it only uses the active tab).
  async function enableModule(moduleKey, tabId) {
    const mod = MODULES.find((m) => m.key === moduleKey);
    if (!mod) return { ok: false, error: t('kit_errUnknownModule') };

    if (!mod.alwaysActiveTab) {
      const permitted = await hasOrigins(mod.origins);
      if (!permitted) {
        return { ok: false, error: t('kit_errNoPermission') };
      }
    }

    const enabledMap = await getEnabledMap();
    enabledMap[mod.key] = true;
    await saveEnabledMap(enabledMap);
    await api.storage.local.remove(PENDING_KEY);
    const state = await syncAllModules();
    const injected = mod.alwaysActiveTab ? false : await injectIntoTabIfMatching(mod, tabId);
    return { ok: true, state, injected };
  }

  // Turns several modules on with one read and one write, so two callers at once cannot undo each other.
  async function enableAll(tabId) {
    const enabledMap = await getEnabledMap();
    for (const mod of MODULES) {
      if (mod.alwaysActiveTab || (await hasOrigins(mod.origins))) enabledMap[mod.key] = true;
    }
    await saveEnabledMap(enabledMap);
    await api.storage.local.remove(PENDING_KEY);
    const state = await syncAllModules();
    for (const mod of MODULES) {
      if (state[mod.key] && !mod.alwaysActiveTab) await injectIntoTabIfMatching(mod, tabId);
    }
    return { ok: true, state };
  }

  // Turns a module off and hands back its site access. Pages that are already open keep running the old script
  // until they reload (modules have no teardown yet), which is why the popup asks you to reload them.
  async function disableModule(moduleKey) {
    const mod = MODULES.find((m) => m.key === moduleKey);
    if (!mod) return { ok: false, error: t('kit_errUnknownModule') };

    const enabledMap = await getEnabledMap();
    enabledMap[mod.key] = false;
    await saveEnabledMap(enabledMap);
    const state = await syncAllModules();

    // Give back the host access nobody else needs (x.com is shared by two modules).
    const stillNeeded = new Set();
    for (const other of MODULES) {
      if (other.key !== mod.key && enabledMap[other.key]) {
        for (const origin of other.origins) stillNeeded.add(origin);
      }
    }
    const origins = mod.origins.filter((origin) => !stillNeeded.has(origin));
    if (origins.length > 0 && api.permissions && api.permissions.remove) {
      try {
        await api.permissions.remove({ origins });
      } catch (_) {}
    }
    return { ok: true, state };
  }

  // Keep content scripts in step after install, browser start and any permission change.
  api.runtime.onInstalled.addListener(() => {
    syncAllModules();
  });

  api.runtime.onStartup.addListener(() => {
    syncAllModules();
  });

  if (api.permissions && api.permissions.onAdded) {
    // The popup may close while the permission dialog is open, so the background finishes the enabling when the grant arrives.
    api.permissions.onAdded.addListener(async () => {
      try {
        const data = await api.storage.local.get(PENDING_KEY);
        const pendingKey = data && data[PENDING_KEY];
        if (!pendingKey) return;
        const tabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
        const tabId = tabs && tabs[0] ? tabs[0].id : null;
        if (pendingKey === '*') {
          await enableAll(tabId);
          return;
        }
        const mod = MODULES.find((m) => m.key === pendingKey);
        if (!mod) return;
        if (!(await hasOrigins(mod.origins))) return;
        await enableModule(mod.key, tabId);
      } catch (_) {}
    });
  }

  if (api.permissions && api.permissions.onRemoved) {
    api.permissions.onRemoved.addListener(() => {
      syncAllModules();
    });
  }

  // Message desk for the popup: state, enable, disable and 'make sure the module is in this tab'.
  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return undefined;

    if (msg.type === 'SAUDALABS_TOOLKIT_GET_STATE') {
      syncAllModules()
        .then((state) => sendResponse({ ok: true, state }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_TOOLKIT_ENABLE') {
      enableModule(msg.moduleKey, msg.tabId)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_TOOLKIT_ENABLE_ALL') {
      enableAll(msg.tabId)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_TOOLKIT_DISABLE') {
      disableModule(msg.moduleKey)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_TOOLKIT_ENSURE_INJECTED') {
      const mod = MODULES.find((m) => m.key === msg.moduleKey);
      if (!mod) {
        sendResponse({ ok: false, error: t('kit_errUnknownModule') });
        return false;
      }
      injectIntoTabIfMatching(mod, msg.tabId)
        .then((injected) => sendResponse({ ok: true, injected }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    return undefined;
  });

  // You reached the end of the service worker. It is allowed to go back to sleep now, and so are you.
})();

importScripts('gemini-bg.js');
