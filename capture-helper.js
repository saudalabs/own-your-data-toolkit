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
    return globalThis.SAUDALABS_I18N.getMessage(key, values.map(String)) || key;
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

  // Where the capture area starts and ends, in viewport coordinates: the whole window normally,
  // or the rectangle of the inner scroller when the page scrolls inside a panel.
  let scrollerEl = null;
  let scrollerRect = null;
  function boundTop() { return scrollerRect ? scrollerRect.y : 0; }
  function boundBottom() {
    return scrollerRect ? scrollerRect.y + scrollerRect.h : (document.documentElement.clientHeight || window.innerHeight);
  }

  // Sticky elements are only "pinned" while stuck to the capture area's edge; when they
  // sit in their natural flow position (e.g. table headers mid-page) they must stay visible.
  function isStuckToViewport(el, cs) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const top = parseFloat(cs.top);
    const bottom = parseFloat(cs.bottom);
    if (!Number.isNaN(top) && Math.abs(rect.top - boundTop() - top) < 1.5) return true;
    if (!Number.isNaN(bottom) && Math.abs(boundBottom() - rect.bottom - bottom) < 1.5) return true;
    return false;
  }

  // Fixed bars glued to the bottom edge (cookie banners, chat widgets) would otherwise be
  // stitched into the middle of the page, because frame 0 is taken with everything visible.
  function isBottomBar(rect) {
    const top = boundTop();
    const bottom = boundBottom();
    return rect.height > 0 && rect.top > top + (bottom - top) / 2 && rect.bottom >= bottom - 48;
  }

  // Only fixed and sticky elements matter, so we find them once and re-check just those on later steps.
  // The first two steps scan the whole page (headers that turn fixed after the first scroll show up
  // then), and a later scan happens only if the page grew or lost elements.
  let pinnedCache = null;
  let pinnedCount = -1;
  let pinScanCalls = 0;

  function collectPinned() {
    const found = [];
    const all = document.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (el === document.documentElement || el === document.body) continue;
      if (!(el instanceof HTMLElement) || el.id === OVERLAY_ID) continue;
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed' || pos === 'sticky') found.push(el);
    }
    return found;
  }

  function setPinnedHidden(hidden, bottomOnly) {
    const count = document.getElementsByTagName('*').length;
    pinScanCalls += 1;
    if (!pinnedCache || pinScanCalls <= 2 || count !== pinnedCount) {
      pinnedCache = collectPinned();
      pinnedCount = count;
    }
    for (const el of pinnedCache) {
      if (!el.isConnected) continue;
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

  // Pages like webmail or dashboards keep the window still and scroll a big panel instead. When the window
  // itself cannot scroll, look for the largest visible element that can, and capture just that rectangle.
  function findInnerScroller() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let best = null;
    let bestArea = 0;
    let bestRange = 0;
    const all = document.querySelectorAll('body, body *');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (!(el instanceof HTMLElement) || el.id === OVERLAY_ID) continue;
      const range = el.scrollHeight - el.clientHeight;
      if (range < 100 || el.clientHeight < 120 || el.clientWidth < 200) continue;
      const cs = getComputedStyle(el);
      if (!/(auto|scroll|overlay)/.test(cs.overflowY) || cs.visibility === 'hidden' || cs.display === 'none') continue;
      const r = el.getBoundingClientRect();
      const x = r.left + el.clientLeft;
      const y = r.top + el.clientTop;
      if (x < -1 || y < -1 || x >= vw || y >= vh) continue;
      const w = Math.min(el.clientWidth, vw - x);
      const h = Math.min(el.clientHeight, vh - y);
      const area = w * h;
      if (area < vw * vh * 0.25) continue;
      if (area > bestArea || (area === bestArea && range > bestRange)) {
        best = { el, rect: { x: Math.max(0, x), y: Math.max(0, y), w, h } };
        bestArea = area;
        bestRange = range;
      }
    }
    return best;
  }

  // Cancel flag for scrolling captures: pressing Esc stops cleanly and opens whatever was captured so far.
  let captureCancelled = false;
  let cancelListenerActive = false;

  function onCaptureCancelKey(e) {
    if (e.key === 'Escape') {
      captureCancelled = true;
    }
  }

  // If the background never sends RESTORE (it crashed, or the tab froze), put the page back by ourselves.
  let watchdogTimer = null;
  let savedOrig = { origX: 0, origY: 0, winX: 0, winY: 0 };
  function armWatchdog() {
    clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => restorePage(savedOrig), 25000);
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
    let scrollWidth = Math.max(
      docEl ? docEl.scrollWidth : 0,
      body ? body.scrollWidth : 0,
      window.innerWidth || 0
    );
    let scrollHeight = Math.max(
      docEl ? docEl.scrollHeight : 0,
      body ? body.scrollHeight : 0,
      window.innerHeight || 0
    );

    injectCaptureStyle();
    startCancelGuard();

    // Reset the per-capture state, then decide whether the window or an inner panel is what scrolls.
    pinnedCache = null;
    pinScanCalls = 0;
    scrollerEl = null;
    scrollerRect = null;
    const windowScrolls = docEl && docEl.scrollHeight - docEl.clientHeight > 8;
    if (!windowScrolls) {
      const found = findInnerScroller();
      if (found) {
        scrollerEl = found.el;
        scrollerRect = found.rect;
        scrollWidth = found.el.scrollWidth;
        scrollHeight = found.el.scrollHeight;
      }
    }

    // clientHeight excludes a horizontal scrollbar; stepping by innerHeight would
    // skip the rows hidden behind it on every frame.
    const clientH = scrollerRect
      ? scrollerRect.h
      : docEl && docEl.clientHeight > 0 ? Math.min(docEl.clientHeight, window.innerHeight) : window.innerHeight;
    const origX = scrollerEl ? scrollerEl.scrollLeft : (window.scrollX || window.pageXOffset || 0);
    const origY = scrollerEl ? scrollerEl.scrollTop : (window.scrollY || window.pageYOffset || 0);
    savedOrig = { origX, origY, winX: window.scrollX || 0, winY: window.scrollY || 0 };
    armWatchdog();

    return {
      ok: true,
      metrics: {
        scrollWidth,
        scrollHeight,
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        clientH,
        dpr: window.devicePixelRatio || 1,
        origX,
        origY,
        scroller: scrollerRect ? { ...scrollerRect } : null,
        title: document.title || 'capture',
        url: window.location.href || '',
      },
    };
  }

  function pageHeight() {
    if (scrollerEl && scrollerEl.isConnected) return scrollerEl.scrollHeight;
    return Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0);
  }

  // If we are at the very end, waits up to 4 s for the page to grow. Pages that really end just cost that wait, once.
  async function waitForMore() {
    const box = scrollerEl && scrollerEl.isConnected ? scrollerEl : null;
    const start = pageHeight();
    const bottom = box ? box.scrollTop + box.clientHeight : (window.scrollY || 0) + window.innerHeight;
    if (start - bottom > 40) return;
    const end = Date.now() + 4000;
    while (Date.now() < end && !captureCancelled) {
      await waitFramesAndDelay(200);
      if (pageHeight() > start + 40) {
        await waitFramesAndDelay(500); // let the new pictures show up
        return;
      }
    }
  }

  // Scrolls, waits, then hides pinned elements. The order matters: sticky headers only reveal
  // whether they are 'stuck' once the page has reached its new position.
  async function scrollToAndSettle(msg) {
    armWatchdog();
    const pos = () => (scrollerEl && scrollerEl.isConnected
      ? { actualX: scrollerEl.scrollLeft, actualY: scrollerEl.scrollTop }
      : { actualX: window.scrollX || window.pageXOffset || 0, actualY: window.scrollY || window.pageYOffset || 0 });
    if (captureCancelled) {
      return { ok: true, cancelled: true, ...pos() };
    }
    if (scrollerEl && scrollerEl.isConnected) {
      scrollerEl.scrollTop = msg.y || 0;
    } else {
      window.scrollTo(msg.x || 0, msg.y || 0);
    }
    await waitFramesAndDelay(70);
    // At the bottom of a feed (Instagram, X...) more posts arrive only after you get there, so give them a chance.
    if (msg.waitForMore) await waitForMore();
    setPinnedHidden(Boolean(msg.hideFixed), Boolean(msg.hideBottomFixed));
    await waitFramesAndDelay(30);
    return { ok: true, cancelled: captureCancelled, scrollHeight: pageHeight(), ...pos() };
  }

  // Cleanup crew: unhides everything, removes our style tag and scrolls the user back to where they were.
  function restorePage(msg) {
    clearTimeout(watchdogTimer);
    stopCancelGuard();
    const pinned = document.querySelectorAll(`[${HIDE_ATTR}]`);
    for (let i = 0; i < pinned.length; i += 1) {
      pinned[i].removeAttribute(HIDE_ATTR);
    }
    const style = document.getElementById(STYLE_ID);
    if (style) style.remove();
    if (scrollerEl && scrollerEl.isConnected) {
      scrollerEl.scrollTop = msg.origY || 0;
      scrollerEl.scrollLeft = msg.origX || 0;
    } else {
      window.scrollTo(msg.origX || 0, msg.origY || 0);
    }
    scrollerEl = null;
    scrollerRect = null;
    pinnedCache = null;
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
      window.removeEventListener('mouseup', onMouseUp, true);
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

    // Listening on the window means letting go of the button outside the page still finishes the selection.
    async function onMouseUp(e) {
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
    }

    overlay.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      cleanup();
    });

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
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
