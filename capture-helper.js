// Page-side helper: injected into the tab being captured. It measures the page, scrolls it,
// hides things that would be stitched twice, and draws the region-selection crosshair.
// It is the only part of the extension that touches the page, so it tiptoes and cleans up after itself.
(() => {
  'use strict';

  // Injected twice? Then the second copy quietly leaves, instead of registering every listener twice.
  if (window.__SAUDALABS_FPC_HELPER__) {
    return;
  }
  window.__SAUDALABS_FPC_HELPER__ = true;

  const api = typeof browser !== 'undefined' ? browser : chrome;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return api.i18n.getMessage(key, values.map(String)) || key;
  }
  // Ids and attribute are namespaced so we cannot collide with whatever the page already owns.
  const STYLE_ID = 'saudalabs-fpc-capture-style';
  const OVERLAY_ID = 'saudalabs-fpc-region-overlay';
  const HIDE_ATTR = 'data-saudalabs-fpc-hidden';

  // Two animation frames plus a short delay: gives the page time to repaint after a scroll,
  // or the screenshot catches it mid-blink.
  function waitFramesAndDelay(ms = 65) {
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(resolve, ms);
        });
      });
    });
  }

  // Turns off smooth scrolling (we would screenshot the page mid-glide) and defines the 'hidden' look for pinned elements.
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

  // Sticky elements are only "pinned" while stuck to the viewport edge; when they
  // sit in their natural flow position (e.g. table headers mid-page) they must stay visible.
  function isStuckToViewport(el, cs) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const top = parseFloat(cs.top);
    const bottom = parseFloat(cs.bottom);
    if (!Number.isNaN(top) && Math.abs(rect.top - top) < 1.5) return true;
    if (!Number.isNaN(bottom) && Math.abs(vh - rect.bottom - bottom) < 1.5) return true;
    return false;
  }

  // Re-evaluated after every scroll step, so headers that only become fixed
  // via JS after scrolling (common "sticky on scroll" pattern) are caught too.
  // Fixed bars glued to the bottom edge (cookie banners, chat widgets) would otherwise be
  // stitched into the middle of the page, because frame 0 is taken with everything visible.
  function isBottomBar(rect) {
    const vh = document.documentElement.clientHeight || window.innerHeight;
    return rect.height > 0 && rect.top > vh / 2 && rect.bottom >= vh - 48;
  }

  function setPinnedHidden(hidden, bottomOnly) {
    const all = document.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (el === document.documentElement || el === document.body) continue;
      if (!(el instanceof HTMLElement) || el.id === OVERLAY_ID) continue;
      let hide = false;
      if (hidden || bottomOnly) {
        const cs = getComputedStyle(el);
        if (cs.position === 'fixed') {
          hide = hidden || isBottomBar(el.getBoundingClientRect());
        } else if (cs.position === 'sticky') {
          hide = isStuckToViewport(el, cs) && (hidden || isBottomBar(el.getBoundingClientRect()));
        }
      }
      if (hide) el.setAttribute(HIDE_ATTR, '1');
      else if (el.hasAttribute(HIDE_ATTR)) el.removeAttribute(HIDE_ATTR);
    }
  }

  // Cancel flag for scrolling captures: pressing Esc stops cleanly and opens whatever was captured so far.
  let captureCancelled = false;
  let cancelListenerActive = false;

  function onCaptureCancelKey(e) {
    if (e.key === 'Escape') {
      captureCancelled = true;
    }
  }

  function startCancelGuard() {
    captureCancelled = false;
    if (!cancelListenerActive) {
      window.addEventListener('keydown', onCaptureCancelKey, true);
      cancelListenerActive = true;
    }
  }

  function stopCancelGuard() {
    if (cancelListenerActive) {
      window.removeEventListener('keydown', onCaptureCancelKey, true);
      cancelListenerActive = false;
    }
    captureCancelled = false;
  }

  // Reports page size, viewport size, pixel ratio and where the user was scrolled, so everything can be put back afterwards.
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
    startCancelGuard();

    // clientHeight excludes a horizontal scrollbar; stepping by innerHeight would
    // skip the rows hidden behind it on every frame.
    const clientH = docEl && docEl.clientHeight > 0 ? Math.min(docEl.clientHeight, window.innerHeight) : window.innerHeight;

    return {
      ok: true,
      metrics: {
        scrollWidth,
        scrollHeight,
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        clientH,
        dpr: window.devicePixelRatio || 1,
        origX: window.scrollX || window.pageXOffset || 0,
        origY: window.scrollY || window.pageYOffset || 0,
        title: document.title || 'capture',
        url: window.location.href || '',
      },
    };
  }

  // Scrolls, waits, then hides pinned elements. The order matters: sticky headers only reveal
  // whether they are 'stuck' once the page has reached its new position.
  async function scrollToAndSettle(msg) {
    if (captureCancelled) {
      return {
        ok: true,
        cancelled: true,
        actualX: window.scrollX || window.pageXOffset || 0,
        actualY: window.scrollY || window.pageYOffset || 0,
      };
    }
    window.scrollTo(msg.x || 0, msg.y || 0);
    await waitFramesAndDelay(70);
    setPinnedHidden(Boolean(msg.hideFixed), Boolean(msg.hideBottomFixed));
    await waitFramesAndDelay(30);
    return {
      ok: true,
      cancelled: captureCancelled,
      actualX: window.scrollX || window.pageXOffset || 0,
      actualY: window.scrollY || window.pageYOffset || 0,
    };
  }

  // Cleanup crew: unhides everything, removes our style tag and scrolls the user back to where they were.
  function restorePage(msg) {
    stopCancelGuard();
    const pinned = document.querySelectorAll(`[${HIDE_ATTR}]`);
    for (let i = 0; i < pinned.length; i += 1) {
      pinned[i].removeAttribute(HIDE_ATTR);
    }
    const style = document.getElementById(STYLE_ID);
    if (style) style.remove();
    window.scrollTo(msg.origX || 0, msg.origY || 0);
    return { ok: true };
  }

  // Draws a dim overlay where the user drags a rectangle. Escape, right-click or a tiny box cancel it.
  // The rectangle is reported to the background, which takes the screenshot.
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
    banner.textContent = t('fpc_regionBanner');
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

    // Removes the overlay and its keyboard listener (the only listener living outside the overlay).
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

    // Keeps the rectangle inside the window and updates the box plus the size badge.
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

  // Message desk for the background: ping, metrics, scroll, restore and start-region. Anything else is ignored.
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

  // You scrolled all the way down here without a single sticky header in sight: take a bow.
})();
