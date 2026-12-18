importScripts('modules-config.js', 'capture-bg.js');

(() => {
  'use strict';

  const api = typeof chrome !== 'undefined' ? chrome : browser;
  const MODULES = globalThis.SAUDALABS_TOOLKIT_MODULES || [];
  const urlMatches = globalThis.SAUDALABS_URL_MATCHES || (() => false);

  const STORAGE_KEY = 'saudalabs_enabled_modules';
  const PENDING_KEY = 'saudalabs_pending_enable';

  async function getEnabledMap() {
    const data = await api.storage.local.get(STORAGE_KEY);
    const raw = data && data[STORAGE_KEY];
    return raw && typeof raw === 'object' ? { ...raw } : {};
  }

  async function saveEnabledMap(map) {
    await api.storage.local.set({ [STORAGE_KEY]: map });
  }

  async function hasOrigins(origins) {
    try {
      return await api.permissions.contains({ origins });
    } catch (_) {
      return false;
    }
  }

  let syncChain = Promise.resolve();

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

    return enabledMap;
  }

  function syncAllModules() {
    syncChain = syncChain.then(syncAllModulesInternal, syncAllModulesInternal);
    return syncChain;
  }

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

  async function enableModule(moduleKey, tabId) {
    const mod = MODULES.find((m) => m.key === moduleKey);
    if (!mod) return { ok: false, error: 'Unknown module' };

    if (!mod.alwaysActiveTab) {
      const permitted = await hasOrigins(mod.origins);
      if (!permitted) {
        return { ok: false, error: 'Host permission not granted' };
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

  async function disableModule(moduleKey) {
    const mod = MODULES.find((m) => m.key === moduleKey);
    if (!mod) return { ok: false, error: 'Unknown module' };

    const enabledMap = await getEnabledMap();
    enabledMap[mod.key] = false;
    await saveEnabledMap(enabledMap);
    const state = await syncAllModules();
    return { ok: true, state };
  }

  api.runtime.onInstalled.addListener(() => {
    syncAllModules();
  });

  api.runtime.onStartup.addListener(() => {
    syncAllModules();
  });

  if (api.permissions && api.permissions.onAdded) {
    api.permissions.onAdded.addListener(async () => {
      try {
        const data = await api.storage.local.get(PENDING_KEY);
        const pendingKey = data && data[PENDING_KEY];
        if (!pendingKey) return;
        const mod = MODULES.find((m) => m.key === pendingKey);
        if (!mod) return;
        if (!(await hasOrigins(mod.origins))) return;

        const tabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
        const tabId = tabs && tabs[0] ? tabs[0].id : null;
        await enableModule(mod.key, tabId);
      } catch (_) {}
    });
  }

  if (api.permissions && api.permissions.onRemoved) {
    api.permissions.onRemoved.addListener(() => {
      syncAllModules();
    });
  }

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

    if (msg.type === 'SAUDALABS_TOOLKIT_DISABLE') {
      disableModule(msg.moduleKey)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_TOOLKIT_ENSURE_INJECTED') {
      const mod = MODULES.find((m) => m.key === msg.moduleKey);
      if (!mod) {
        sendResponse({ ok: false, error: 'Unknown module' });
        return false;
      }
      injectIntoTabIfMatching(mod, msg.tabId)
        .then((injected) => sendResponse({ ok: true, injected }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    return undefined;
  });
})();
