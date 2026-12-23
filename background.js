// Service worker of the toolkit. importScripts pulls in the module list and the capture engine
// (capture-bg.js, a copy of the standalone background.js), so everything lives in one worker.
// Firefox has no importScripts here: its manifest lists the same files instead.
if (typeof importScripts === 'function') importScripts('textos.js', 'idioma.js', 'modules-config.js', 'capture-bg.js', 'gemini-bg.js');

(() => {
  'use strict';

  const api = typeof chrome !== 'undefined' ? chrome : browser;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return globalThis.SAUDALABS_I18N.getMessage(key, values.map(String)) || key;
  }
  const MODULES = globalThis.SAUDALABS_TOOLKIT_MODULES || [];
  const urlMatches = globalThis.SAUDALABS_URL_MATCHES || (() => false);
  const originOfMatch = globalThis.SAUDALABS_ORIGIN_OF_MATCH || ((p) => p);

  // Changes to the on/off map run one at a time, so two quick toggles cannot overwrite each other.
  let mutationLock = Promise.resolve();
  function withLock(fn) {
    const run = mutationLock.then(fn, fn);
    mutationLock = run.catch(() => {});
    return run;
  }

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

  // True when the user has granted every one of these hosts.
  async function hasOrigins(origins) {
    try {
      return await api.permissions.contains({ origins });
    } catch (_) {
      return false;
    }
  }

  // The hosts of this module that the user has granted (one by one).
  async function grantedOrigins(mod) {
    const out = [];
    for (const origin of mod.origins) {
      if (await hasOrigins([origin])) out.push(origin);
    }
    return out;
  }

  // Does the module have the access it needs? 'any' modules only need one of their sites; the others need all.
  async function hasModuleAccess(mod) {
    if (mod.originsMode === 'any') return (await grantedOrigins(mod)).length > 0;
    return hasOrigins(mod.origins);
  }

  // Content-script patterns to register: for 'any' modules, only the sites that were actually granted.
  async function matchesToRegister(mod) {
    if (mod.originsMode !== 'any') return mod.matches;
    const granted = new Set(await grantedOrigins(mod));
    return mod.matches.filter((m) => granted.has(originOfMatch(m)));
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
    const existingMatches = new Map(existing.map((s) => [s.id, JSON.stringify([...(s.matches || [])].sort())]));
    const disabledNow = [];

    const toRegister = [];
    const toUnregister = [];

    const idsOf = (mod) => (mod.pageFile ? [mod.scriptId, `${mod.scriptId}-page`] : [mod.scriptId]);
    for (const mod of MODULES) {
      const wantsEnabled = Boolean(enabledMap[mod.key]);
      if (mod.alwaysActiveTab) {
        continue;
      }
      const permitted = wantsEnabled ? await hasModuleAccess(mod) : false;

      if (wantsEnabled && !permitted) {
        enabledMap[mod.key] = false;
        disabledNow.push(mod.key);
        mapChanged = true;
      }

      if (wantsEnabled && permitted) {
        const matches = await matchesToRegister(mod);
        const sameMatches = existingMatches.get(mod.scriptId) === JSON.stringify([...matches].sort());
        if (sameMatches && idsOf(mod).every((id) => existingIds.has(id))) continue;
        toUnregister.push(...idsOf(mod).filter((id) => existingIds.has(id))); // something changed: register again
        const [id, pageId] = idsOf(mod);
        const scripts = [{ id, js: ['textos.js', 'idioma.js', mod.file], matches, runAt: 'document_idle', persistAcrossSessions: true }];
        if (pageId) scripts.push({ id: pageId, js: [mod.pageFile], matches, runAt: 'document_start', world: 'MAIN', persistAcrossSessions: true });
        toRegister.push({ mod, scripts });
      } else {
        toUnregister.push(...idsOf(mod).filter((id) => existingIds.has(id)));
      }
    }

    if (toUnregister.length > 0) {
      try {
        await api.scripting.unregisterContentScripts({ ids: toUnregister });
      } catch (_) {}
    }

    // One broken registration must not stop the others, the saved state or the menu.
    for (const { mod: failed, scripts } of toRegister) {
      try {
        await api.scripting.registerContentScripts(scripts);
      } catch (_) {
        enabledMap[failed.key] = false;
        disabledNow.push(failed.key);
        mapChanged = true;
      }
    }

    try {
      if (mapChanged) {
        // Re-read before saving so a toggle that landed meanwhile is not overwritten.
        const fresh = await getEnabledMap();
        for (const key of Object.keys(enabledMap)) if (enabledMap[key] === false && (disabledNow.includes(key) || !fresh[key])) fresh[key] = false;
        await saveEnabledMap(fresh);
        Object.assign(enabledMap, fresh);
      }
    } finally {
      try { globalThis.SAUDALABS_FPC_MENU(Boolean(enabledMap.full_page_capture)); } catch (_) {}
    }
    return enabledMap;
  }

  // The capture engine asks this before answering a keyboard shortcut.
  // When the module is off the shortcut says so on the toolbar icon, instead of doing nothing silently.
  globalThis.SAUDALABS_FPC_ALLOWED = async () => {
    if (Boolean((await getEnabledMap()).full_page_capture)) return true;
    try {
      const info = api.runtime.getManifest();
      const normal = info.action.default_title;
      api.action.setBadgeText({ text: '!' });
      api.action.setTitle({ title: `${normal}\n⚠ ${t('kit_errModuleOff')}` });
      setTimeout(() => {
        api.action.setBadgeText({ text: '' });
        api.action.setTitle({ title: normal });
      }, 6000);
    } catch (_) {}
    return false;
  };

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
      if (mod.pageFile) await api.scripting.executeScript({ target: { tabId }, files: [mod.pageFile], world: 'MAIN' });
      await api.scripting.executeScript({
        target: { tabId },
        files: ['textos.js', 'idioma.js', mod.file],
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  // Turns a module on: needs its host permission first (the capture module needs none, it only uses the active tab).
  function enableModule(moduleKey, tabId) {
    return withLock(() => enableModuleInternal(moduleKey, tabId));
  }

  async function enableModuleInternal(moduleKey, tabId) {
    const mod = MODULES.find((m) => m.key === moduleKey);
    if (!mod) return { ok: false, error: t('kit_errUnknownModule') };

    if (!mod.alwaysActiveTab) {
      const permitted = await hasModuleAccess(mod);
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
  function enableAll(tabId) {
    return withLock(() => enableAllInternal(tabId));
  }

  async function enableAllInternal(tabId) {
    const enabledMap = await getEnabledMap();
    for (const mod of MODULES) {
      if (mod.alwaysActiveTab || (await hasModuleAccess(mod))) enabledMap[mod.key] = true;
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
  function disableModule(moduleKey) {
    return withLock(() => disableModuleInternal(moduleKey));
  }

  async function disableModuleInternal(moduleKey) {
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
      for (const origin of origins) {
        try {
          if (await hasOrigins([origin])) await api.permissions.remove({ origins: [origin] });
        } catch (_) {}
      }
    }
    return { ok: true, state };
  }

  // Keep content scripts in step after install, browser start and any permission change.
  // An update may bring new files, so the old registrations go first. A new language redraws the right-click menu.
  globalThis.SAUDALABS_I18N.onChange(() => syncAllModules());
  api.runtime.onInstalled.addListener(async () => {
    try { await api.scripting.unregisterContentScripts(); } catch (_) {}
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
        if (!(await hasModuleAccess(mod))) return;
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

