// Toolkit popup: one card per module with an on/off switch, plus quick actions for the current tab.
// Turning a module on asks for its site permission first; nothing is requested until you flip a switch.
(() => {
  'use strict';

  const api = typeof chrome !== 'undefined' ? chrome : browser;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return globalThis.SAUDALABS_I18N.getMessage(key, values.map(String)) || key;
  }

  // Fills the static markup (data-i18n) and the version line.
  function applyStaticTexts() {
    document.documentElement.lang = globalThis.SAUDALABS_I18N.getUILanguage();
    for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
    document.getElementById('subtitle').textContent = t('kit_subtitle', api.runtime.getManifest().version);
  }
  const MODULES = globalThis.SAUDALABS_TOOLKIT_MODULES || [];
  const urlMatches = globalThis.SAUDALABS_URL_MATCHES || (() => false);
  const PENDING_KEY = 'saudalabs_pending_enable';
  const originOfMatch = globalThis.SAUDALABS_ORIGIN_OF_MATCH || ((p) => p);

  // What to ask the browser for when a module is switched on (x.com is left out for AI Chat: it is only asked on Grok).
  function requestOriginsFor(mod) {
    return mod.coreOrigins || mod.origins;
  }

  // The host of the page you are on, if this module runs there.
  function currentSiteOrigin(mod) {
    const url = currentTab && currentTab.url ? currentTab.url : '';
    const hit = (mod.matches || []).find((m) => urlMatches(url, [m]));
    return hit ? originOfMatch(hit) : null;
  }

  const modulesListEl = document.getElementById('modulesList');
  const activeCounterEl = document.getElementById('activeCounter');
  const noticeBoxEl = document.getElementById('noticeBox');
  const enableAllEl = document.getElementById('enableAll');

  let currentTab = null;
  let enabledState = {};

  // One notice line at the top; empty text hides it.
  function showNotice(msg) {
    if (!noticeBoxEl) return;
    if (!msg) {
      noticeBoxEl.textContent = '';
      noticeBoxEl.classList.remove('visible');
      return;
    }
    noticeBoxEl.textContent = msg;
    noticeBoxEl.classList.add('visible');
  }

  // '2 / 5 active' pill.
  function updateCounter() {
    const activeCount = MODULES.filter((m) => Boolean(enabledState[m.key])).length;
    activeCounterEl.textContent = t('kit_counter', activeCount, MODULES.length);
  }

  // Reads the current tab and the enabled map from the background, then draws the cards.
  async function refreshState() {
    try {
      const tabs = await api.tabs.query({ active: true, currentWindow: true });
      currentTab = tabs && tabs[0] ? tabs[0] : null;
    } catch (_) {
      currentTab = null;
    }

    try {
      const resp = await api.runtime.sendMessage({ type: 'SAUDALABS_TOOLKIT_GET_STATE' });
      if (resp && resp.ok && resp.state) {
        enabledState = resp.state;
      }
    } catch (_) {}

    render();
  }

  // Switch handler. The pending key is stored BEFORE the permission prompt because the popup closes the moment
  // the browser shows it, and the background must still know what to enable afterwards.
  async function handleToggle(mod, checkboxEl) {
    showNotice('');
    checkboxEl.disabled = true;

    try {
      if (checkboxEl.checked) {
        if (!mod.alwaysActiveTab) {
          // Persist intent synchronously before permission prompt in case popup closes
          api.storage.local.set({ [PENDING_KEY]: mod.key });

          const granted = await api.permissions.request({ origins: requestOriginsFor(mod) });
          if (!granted) {
            api.storage.local.remove(PENDING_KEY);
            checkboxEl.checked = false;
            enabledState[mod.key] = false;
            showNotice(t('kit_noticePermDeclined', mod.name));
            render();
            return;
          }
        }

        const resp = await api.runtime.sendMessage({
          type: 'SAUDALABS_TOOLKIT_ENABLE',
          moduleKey: mod.key,
          tabId: currentTab && currentTab.id ? currentTab.id : null,
        });

        if (resp && resp.ok && resp.state) {
          enabledState = resp.state;
        } else {
          enabledState[mod.key] = true;
        }
      } else {
        const resp = await api.runtime.sendMessage({
          type: 'SAUDALABS_TOOLKIT_DISABLE',
          moduleKey: mod.key,
        });
        if (resp && resp.ok && resp.state) {
          enabledState = resp.state;
        } else {
          enabledState[mod.key] = false;
        }
        // A script that is already running in an open tab survives until that tab reloads.
        if (!mod.alwaysActiveTab) showNotice(t('kit_noticeReloadToFinish', mod.name));
      }
    } catch (err) {
      checkboxEl.checked = Boolean(enabledState[mod.key]);
      showNotice(t('kit_noticeUpdateFailed', mod.name, err && err.message ? err.message : err));
    } finally {
      checkboxEl.disabled = false;
      render();
    }
  }

  // 'Turn everything on': one permission question instead of four.
  async function handleEnableAll() {
    showNotice('');
    try {
      api.storage.local.set({ [PENDING_KEY]: '*' });
      const granted = await api.permissions.request({ origins: [...new Set(MODULES.flatMap((m) => requestOriginsFor(m)))] });
      if (!granted) {
        api.storage.local.remove(PENDING_KEY);
        showNotice(t('kit_noticePermDeclined', 'Own Your Data'));
        return;
      }
      const resp = await api.runtime.sendMessage({ type: 'SAUDALABS_TOOLKIT_ENABLE_ALL', tabId: currentTab && currentTab.id ? currentTab.id : null });
      if (resp && resp.ok && resp.state) enabledState = resp.state;
      render();
    } catch (err) {
      showNotice(t('kit_noticeUpdateFailed', 'Own Your Data', err && err.message ? err.message : err));
    }
  }

  // 'Open on this tab': enables the module if needed, makes sure its script is in the tab, then asks it to open its panel.
  async function handleOpenCurrentTab(mod) {
    showNotice('');
    if (!currentTab || !currentTab.id) return;

    try {
      if (!enabledState[mod.key]) {
        api.storage.local.set({ [PENDING_KEY]: mod.key });
        // 'any' modules only need the site you are on; the others ask for all of their sites.
        const siteOrigin = mod.originsMode === 'any' ? currentSiteOrigin(mod) : null;
        const granted = await api.permissions.request({ origins: siteOrigin ? [siteOrigin] : requestOriginsFor(mod) });
        if (!granted) {
          api.storage.local.remove(PENDING_KEY);
          showNotice(t('kit_noticePermRequired', mod.name));
          return;
        }
        const enableResp = await api.runtime.sendMessage({
          type: 'SAUDALABS_TOOLKIT_ENABLE',
          moduleKey: mod.key,
          tabId: currentTab.id,
        });
        if (enableResp && enableResp.ok && enableResp.state) {
          enabledState = enableResp.state;
        } else {
          enabledState[mod.key] = true;
        }
        render();
      } else {
        // Enabled, but maybe not yet allowed on this particular site (for example Grok on x.com).
        const siteOrigin = mod.originsMode === 'any' ? currentSiteOrigin(mod) : null;
        if (siteOrigin) {
          // Already allowed? Then the browser says yes without asking. (Firefox only accepts this as the first step after the click.)
          const granted = await api.permissions.request({ origins: [siteOrigin] });
          if (!granted) {
            showNotice(t('kit_noticePermRequired', mod.name));
            return;
          }
          await api.runtime.sendMessage({ type: 'SAUDALABS_TOOLKIT_GET_STATE' }); // registers the new site
        }
        await api.runtime.sendMessage({
          type: 'SAUDALABS_TOOLKIT_ENSURE_INJECTED',
          moduleKey: mod.key,
          tabId: currentTab.id,
        });
      }

      const resp = await api.tabs.sendMessage(currentTab.id, { type: mod.openMessage });
      if (resp && resp.opened) {
        window.close();
      } else if (resp && resp.reason) {
        showNotice(resp.reason);
      } else {
        showNotice(t('kit_noticeReloadOnce', mod.name));
      }
    } catch (_) {
      showNotice(t('kit_noticeReloadActivate', mod.name));
    }
  }

  // Capture buttons of the Full Page Capture card; they talk to the capture engine in the background.
  async function handleQuickCapture(mode, btns) {
    showNotice('');
    if (!currentTab || !currentTab.id) {
      showNotice(t('fpc_errNoActiveTab'));
      return;
    }
    for (const b of btns) b.disabled = true;
    if (mode === 'full') showNotice(t('kit_noticeScrolling'));
    else if (mode === 'visible') showNotice(t('kit_noticeVisible'));
    else showNotice(t('kit_noticeRegion'));

    try {
      const resp = await api.runtime.sendMessage({
        type: 'SAUDALABS_FPC_CAPTURE',
        mode,
        tabId: currentTab.id,
      });
      if (!resp || !resp.ok) {
        throw new Error((resp && resp.error) || t('fpc_errCaptureFailed'));
      }
      window.close();
    } catch (err) {
      for (const b of btns) b.disabled = false;
      showNotice(err && err.message ? err.message : String(err));
    }
  }

  // Redraws the whole list. Cards are built with textContent only, so module names can never inject markup.
  function render() {
    updateCounter();
    enableAllEl.hidden = MODULES.every((m) => Boolean(enabledState[m.key]));
    modulesListEl.textContent = '';

    const tabUrl = currentTab && currentTab.url ? currentTab.url : '';

    for (const mod of MODULES) {
      const isActive = Boolean(enabledState[mod.key]);
      const isOnSupportedTab = urlMatches(tabUrl, mod.matches);

      const card = document.createElement('div');
      card.className = 'card';

      const top = document.createElement('div');
      top.className = 'card-top';

      const info = document.createElement('div');
      info.className = 'card-info';

      const badge = document.createElement('div');
      badge.className = 'badge';
      badge.style.background = mod.accent;
      badge.textContent = mod.badge;

      const meta = document.createElement('div');
      meta.className = 'meta';

      const nameEl = document.createElement('div');
      nameEl.className = 'mod-name';
      nameEl.textContent = mod.name;

      const subEl = document.createElement('div');
      subEl.className = 'mod-sub';
      subEl.textContent = t(mod.subtitleKey);

      meta.append(nameEl, subEl);
      info.append(badge, meta);

      const controls = document.createElement('div');
      controls.className = 'controls';

      const pill = document.createElement('span');
      pill.className = isActive ? 'pill active' : 'pill';
      pill.textContent = t(isActive ? 'kit_pillActive' : 'kit_pillOff');

      const switchLabel = document.createElement('label');
      switchLabel.className = 'switch';
      switchLabel.title = t(isActive ? 'kit_switchDisable' : 'kit_switchEnable', mod.name);

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = isActive;
      checkbox.setAttribute('aria-label', t(isActive ? 'kit_switchDisable' : 'kit_switchEnable', mod.name));
      checkbox.addEventListener('change', () => handleToggle(mod, checkbox));

      const slider = document.createElement('span');
      slider.className = 'slider';

      switchLabel.append(checkbox, slider);
      controls.append(pill, switchLabel);

      top.append(info, controls);
      card.appendChild(top);

      if (mod.alwaysActiveTab && isActive) {
        const capActions = document.createElement('div');
        capActions.className = 'cap-actions';

        const btnFull = document.createElement('button');
        btnFull.type = 'button';
        btnFull.className = 'cap-btn';
        btnFull.textContent = t('kit_capFull');

        const btnLoaded = document.createElement('button');
        btnLoaded.type = 'button';
        btnLoaded.className = 'cap-btn';
        btnLoaded.textContent = t('kit_capLoaded');
        btnLoaded.title = t('kit_capLoadedTip');

        const btnVisible = document.createElement('button');
        btnVisible.type = 'button';
        btnVisible.className = 'cap-btn';
        btnVisible.textContent = t('kit_capVisible');

        const btnRegion = document.createElement('button');
        btnRegion.type = 'button';
        btnRegion.className = 'cap-btn';
        btnRegion.textContent = t('kit_capRegion');

        const allCapBtns = [btnFull, btnLoaded, btnVisible, btnRegion];
        btnFull.addEventListener('click', () => handleQuickCapture('full', allCapBtns));
        btnLoaded.addEventListener('click', () => handleQuickCapture('loaded', allCapBtns));
        btnVisible.addEventListener('click', () => handleQuickCapture('visible', allCapBtns));
        btnRegion.addEventListener('click', () => handleQuickCapture('region', allCapBtns));

        capActions.append(btnFull, btnLoaded, btnVisible, btnRegion);
        card.appendChild(capActions);

        // The shortcut lives in each button's tooltip, and the tip points at the right-click menu.
        if (api.commands) {
          api.commands.getAll((list) => {
            for (const { name, shortcut } of list || []) {
              const btn = { 'capture-full': btnFull, 'capture-loaded': btnLoaded, 'capture-visible': btnVisible, 'capture-region': btnRegion }[name];
              if (btn && shortcut) btn.title = shortcut;
            }
          });
        }
        const tip = document.createElement('p');
        tip.className = 'cap-tip';
        tip.textContent = t('kit_capTip');
        card.appendChild(tip);
      } else if (isOnSupportedTab) {
        const actions = document.createElement('div');
        actions.className = 'card-actions';

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'open-btn';
        openBtn.textContent = t(isActive ? 'kit_openCurrent' : 'kit_enableOpen');
        openBtn.addEventListener('click', () => handleOpenCurrentTab(mod));

        actions.appendChild(openBtn);
        card.appendChild(actions);
      }

      modulesListEl.appendChild(card);
    }
  }

  enableAllEl.addEventListener('click', handleEnableAll);
  applyStaticTexts();
  globalThis.SAUDALABS_I18N.onChange(() => { applyStaticTexts(); render(); });
  document.querySelector('.footer').append(globalThis.SAUDALABS_I18N.picker());
  refreshState();

  // All cards drawn, all switches wired, and you read every line: that deserves a toggle labelled 'Active'.
})();
