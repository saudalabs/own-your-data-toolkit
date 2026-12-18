(() => {
  'use strict';

  if (window.__SAUDALABS_FPC_HELPER__) {
    return;
  }
  window.__SAUDALABS_FPC_HELPER__ = true;

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const STYLE_ID = 'saudalabs-fpc-capture-style';
  const OVERLAY_ID = 'saudalabs-fpc-region-overlay';
  const PIN_ATTR = 'data-saudalabs-fpc-pin';
  const HIDE_ATTR = 'data-saudalabs-fpc-hidden';

  function waitFramesAndDelay(ms = 65) {
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(resolve, ms);
        });
      });
    });
  }

  function injectCaptureStyle() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = [
        'html, body { scroll-behavior: auto !important; }',
        `[${HIDE_ATTR}="1"] { visibility: hidden !important; transition: none !important; animation: none !important; }`
      ].join('\n');
      (document.head || document.documentElement).appendChild(style);
    }
  }

  function markPinnedElements() {
    const all = document.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (!el || el === document.documentElement || el === document.body) continue;
      if (!(el instanceof HTMLElement)) continue;
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed' || pos === 'sticky') {
        el.setAttribute(PIN_ATTR, '1');
      }
    }
  }

  function setPinnedHidden(hidden) {
    const pinned = document.querySelectorAll(`[${PIN_ATTR}="1"]`);
    for (let i = 0; i < pinned.length; i += 1) {
      if (hidden) {
        pinned[i].setAttribute(HIDE_ATTR, '1');
      } else {
        pinned[i].removeAttribute(HIDE_ATTR);
      }
    }
  }

  function getMetrics() {
    const docEl = document.documentElement;
    const body = document.body;
    const scrollWidth = Math.max(
      docEl ? docEl.scrollWidth : 0,
      body ? body.scrollWidth : 0,
      window.innerWidth || 0
    );
    const scrollHeight = Math.max(
      docEl ? docEl.scrollHeight : 0,
      body ? body.scrollHeight : 0,
      window.innerHeight || 0
    );

    injectCaptureStyle();
    markPinnedElements();

    return {
      ok: true,
      metrics: {
        scrollWidth,
        scrollHeight,
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
        origX: window.scrollX || window.pageXOffset || 0,
        origY: window.scrollY || window.pageYOffset || 0,
        title: document.title || 'capture',
        url: window.location.href || '',
      },
    };
  }

  async function scrollToAndSettle(msg) {
    setPinnedHidden(Boolean(msg.hideFixed));
    window.scrollTo(msg.x || 0, msg.y || 0);
    await waitFramesAndDelay(70);
    return {
      ok: true,
      actualX: window.scrollX || window.pageXOffset || 0,
      actualY: window.scrollY || window.pageYOffset || 0,
    };
  }

  function restorePage(msg) {
    const pinned = document.querySelectorAll(`[${PIN_ATTR}]`);
    for (let i = 0; i < pinned.length; i += 1) {
      pinned[i].removeAttribute(PIN_ATTR);
      pinned[i].removeAttribute(HIDE_ATTR);
    }
    const style = document.getElementById(STYLE_ID);
    if (style) style.remove();
    window.scrollTo(msg.origX || 0, msg.origY || 0);
    return { ok: true };
  }

  function startRegionSelect() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483647',
      background: 'rgba(11, 15, 25, 0.32)',
      cursor: 'crosshair',
      userSelect: 'none',
      WebkitUserSelect: 'none',
    });

    const banner = document.createElement('div');
    banner.textContent = 'Drag to select capture region · Press Esc to cancel';
    Object.assign(banner.style, {
      position: 'fixed',
      top: '16px',
      left: '50%',
      transform: 'translateX(-50%)',
      background: 'rgba(15, 23, 42, 0.94)',
      color: '#f8fafc',
      border: '1px solid rgba(56, 189, 248, 0.55)',
      borderRadius: '999px',
      padding: '8px 16px',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fontSize: '13px',
      fontWeight: '600',
      boxShadow: '0 10px 30px rgba(0, 0, 0, 0.45)',
      pointerEvents: 'none',
    });

    const selBox = document.createElement('div');
    Object.assign(selBox.style, {
      position: 'fixed',
      display: 'none',
      border: '2px solid #38bdf8',
      background: 'rgba(56, 189, 248, 0.14)',
      boxShadow: '0 0 0 9999px rgba(11, 15, 25, 0.38)',
      pointerEvents: 'none',
    });

    const sizeBadge = document.createElement('div');
    Object.assign(sizeBadge.style, {
      position: 'fixed',
      display: 'none',
      background: '#0f172a',
      color: '#38bdf8',
      border: '1px solid rgba(56, 189, 248, 0.5)',
      borderRadius: '6px',
      padding: '2px 7px',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: '11px',
      fontWeight: '700',
      pointerEvents: 'none',
    });

    overlay.append(selBox, banner, sizeBadge);
    document.documentElement.appendChild(overlay);

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let rect = { x: 0, y: 0, width: 0, height: 0 };

    function cleanup() {
      window.removeEventListener('keydown', onKeyDown, true);
      overlay.remove();
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup();
      }
    }

    function updateBox(curX, curY) {
      const x = Math.max(0, Math.min(startX, curX));
      const y = Math.max(0, Math.min(startY, curY));
      const maxX = Math.min(window.innerWidth, Math.max(startX, curX));
      const maxY = Math.min(window.innerHeight, Math.max(startY, curY));
      const w = Math.round(maxX - x);
      const h = Math.round(maxY - y);
      rect = { x: Math.round(x), y: Math.round(y), width: w, height: h };

      selBox.style.display = 'block';
      selBox.style.left = `${rect.x}px`;
      selBox.style.top = `${rect.y}px`;
      selBox.style.width = `${rect.width}px`;
      selBox.style.height = `${rect.height}px`;

      sizeBadge.style.display = 'block';
      sizeBadge.textContent = `${rect.width} × ${rect.height}`;
      sizeBadge.style.left = `${Math.min(window.innerWidth - 95, rect.x)}px`;
      sizeBadge.style.top = `${rect.y > 28 ? rect.y - 24 : rect.y + rect.height + 6}px`;
    }

    overlay.addEventListener('mousedown', (e) => {
      if (e.button !== 0) {
        cleanup();
        return;
      }
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      banner.style.display = 'none';
      updateBox(startX, startY);
    });

    overlay.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      updateBox(e.clientX, e.clientY);
    });

    overlay.addEventListener('mouseup', async (e) => {
      if (!dragging) return;
      dragging = false;
      updateBox(e.clientX, e.clientY);
      cleanup();

      if (rect.width < 8 || rect.height < 8) {
        return;
      }

      await waitFramesAndDelay(70);
      api.runtime.sendMessage({
        type: 'SAUDALABS_FPC_REGION_SELECTED',
        rect: {
          ...rect,
          dpr: window.devicePixelRatio || 1,
          viewportW: window.innerWidth,
          viewportH: window.innerHeight,
          title: document.title || 'region-capture',
          url: window.location.href || '',
        },
      });
    });

    overlay.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      cleanup();
    });

    window.addEventListener('keydown', onKeyDown, true);
    return { ok: true };
  }

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return undefined;

    if (msg.type === 'SAUDALABS_FPC_PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'SAUDALABS_FPC_GET_METRICS') {
      sendResponse(getMetrics());
      return false;
    }

    if (msg.type === 'SAUDALABS_FPC_SCROLL_TO') {
      scrollToAndSettle(msg)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_FPC_RESTORE') {
      sendResponse(restorePage(msg));
      return false;
    }

    if (msg.type === 'SAUDALABS_FPC_START_REGION') {
      sendResponse(startRegionSelect());
      return false;
    }

    return undefined;
  });
})();
