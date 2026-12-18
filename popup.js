(() => {
  'use strict';

  const api = typeof chrome !== 'undefined' ? chrome : browser;
  const MODULES = globalThis.SAUDALABS_TOOLKIT_MODULES || [];
  const urlMatches = globalThis.SAUDALABS_URL_MATCHES || (() => false);
  const PENDING_KEY = 'saudalabs_pending_enable';

  const modulesListEl = document.getElementById('modulesList');
  const activeCounterEl = document.getElementById('activeCounter');
  const noticeBoxEl = document.getElementById('noticeBox');

  let currentTab = null;
  let enabledState = {};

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

  function updateCounter() {
    const activeCount = MODULES.filter((m) => Boolean(enabledState[m.key])).length;
    activeCounterEl.textContent = `${activeCount} / ${MODULES.length} active`;
  }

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

  async function handleToggle(mod, checkboxEl) {
    showNotice('');
    checkboxEl.disabled = true;

    try {
      if (checkboxEl.checked) {
        if (!mod.alwaysActiveTab) {
          // Persist intent synchronously before permission prompt in case popup closes
          api.storage.local.set({ [PENDING_KEY]: mod.key });

          const granted = await api.permissions.request({ origins: mod.origins });
          if (!granted) {
            api.storage.local.remove(PENDING_KEY);
            checkboxEl.checked = false;
            enabledState[mod.key] = false;
            showNotice(`Permission declined for ${mod.name}. Nothing was enabled.`);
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
      }
    } catch (err) {
      checkboxEl.checked = Boolean(enabledState[mod.key]);
      showNotice(`Could not update ${mod.name}: ${err && err.message ? err.message : err}`);
    } finally {
      checkboxEl.disabled = false;
      render();
    }
  }

  async function handleOpenCurrentTab(mod) {
    showNotice('');
    if (!currentTab || !currentTab.id) return;

    try {
      if (!enabledState[mod.key]) {
        api.storage.local.set({ [PENDING_KEY]: mod.key });
        const granted = await api.permissions.request({ origins: mod.origins });
        if (!granted) {
          api.storage.local.remove(PENDING_KEY);
          showNotice(`Permission required to run ${mod.name} on this site.`);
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
        showNotice(`Reload the tab once if ${mod.name} did not open yet.`);
      }
    } catch (_) {
      showNotice(`Reload this tab once to activate ${mod.name}.`);
    }
  }

  async function handleQuickCapture(mode, btns) {
    showNotice('');
    if (!currentTab || !currentTab.id) {
      showNotice('No active browser tab found.');
      return;
    }
    for (const b of btns) b.disabled = true;
    if (mode === 'full') showNotice('Scrolling & stitching page… keep this tab open.');
    else if (mode === 'visible') showNotice('Capturing visible area…');
    else showNotice('Drag on the page to select capture region…');

    try {
      const resp = await api.runtime.sendMessage({
        type: 'SAUDALABS_FPC_CAPTURE',
        mode,
        tabId: currentTab.id,
      });
      if (!resp || !resp.ok) {
        throw new Error((resp && resp.error) || 'Capture failed.');
      }
      window.close();
    } catch (err) {
      for (const b of btns) b.disabled = false;
      showNotice(err && err.message ? err.message : String(err));
    }
  }

  function render() {
    updateCounter();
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
      subEl.textContent = mod.subtitle;

      meta.append(nameEl, subEl);
      info.append(badge, meta);

      const controls = document.createElement('div');
      controls.className = 'controls';

      const pill = document.createElement('span');
      pill.className = isActive ? 'pill active' : 'pill';
      pill.textContent = isActive ? 'Active' : 'Off';

      const switchLabel = document.createElement('label');
      switchLabel.className = 'switch';
      switchLabel.title = isActive ? `Disable ${mod.name}` : `Enable ${mod.name}`;

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = isActive;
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
        btnFull.textContent = 'Capture Full Page';

        const btnVisible = document.createElement('button');
        btnVisible.type = 'button';
        btnVisible.className = 'cap-btn';
        btnVisible.textContent = 'Visible Area';

        const btnRegion = document.createElement('button');
        btnRegion.type = 'button';
        btnRegion.className = 'cap-btn';
        btnRegion.textContent = 'Select Region';

        const allCapBtns = [btnFull, btnVisible, btnRegion];
        btnFull.addEventListener('click', () => handleQuickCapture('full', allCapBtns));
        btnVisible.addEventListener('click', () => handleQuickCapture('visible', allCapBtns));
        btnRegion.addEventListener('click', () => handleQuickCapture('region', allCapBtns));

        capActions.append(btnFull, btnVisible, btnRegion);
        card.appendChild(capActions);
      } else if (isOnSupportedTab) {
        const actions = document.createElement('div');
        actions.className = 'card-actions';

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'open-btn';
        openBtn.textContent = isActive ? 'Open on current tab' : 'Enable & Open on current tab';
        openBtn.addEventListener('click', () => handleOpenCurrentTab(mod));

        actions.appendChild(openBtn);
        card.appendChild(actions);
      }

      modulesListEl.appendChild(card);
    }
  }

  refreshState();
})();
