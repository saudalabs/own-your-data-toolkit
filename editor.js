// The editor tab: stitches the captured frames into one canvas, offers blur, highlight and
// red-box tools, and exports to PNG, JPG, PDF, clipboard or the printer. Everything stays on this machine.
(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return globalThis.SAUDALABS_I18N.getMessage(key, values.map(String)) || key;
  }

  // Fills the static markup: data-i18n -> text, data-i18n-title -> tooltip.
  function applyStaticTexts() {
    document.documentElement.lang = globalThis.SAUDALABS_I18N.getUILanguage();
    for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
    for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  }

  // The pure-JS PDF builder lives in pdf-export.js, which is loaded before this file.
  const pdfLib = globalThis.SAUDALABS_PDF_EXPORT;

  const canvas = document.getElementById('editorCanvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const previewBox = document.getElementById('previewBox');
  const dimsBadge = document.getElementById('dimsBadge');
  const noticeBanner = document.getElementById('noticeBanner');
  const toolHint = document.getElementById('toolHint');
  const toastMsg = document.getElementById('toastMsg');

  const toolBlur = document.getElementById('toolBlur');
  const toolHighlight = document.getElementById('toolHighlight');
  const toolCallout = document.getElementById('toolCallout');
  const toolPan = document.getElementById('toolPan');
  const toolArrow = document.getElementById('toolArrow');
  const toolText = document.getElementById('toolText');
  const toolCrop = document.getElementById('toolCrop');
  const btnUndo = document.getElementById('btnUndo');
  const btnZoom = document.getElementById('btnZoom');

  const btnPng = document.getElementById('btnPng');
  const btnJpg = document.getElementById('btnJpg');
  const btnPdf = document.getElementById('btnPdf');
  const pdfModeSel = document.getElementById('pdfMode');
  const btnCopy = document.getElementById('btnCopy');
  const btnPrint = document.getElementById('btnPrint');

  // Editor state: current tool, zoom mode, the title used for file names, and the capture's pixel ratio.
  let activeTool = 'blur';
  let fitWidth = true;
  let captureTitle = 'full-page-capture';
  let captureUrl = '';
  let dprScale = 1;
  const undoStack = [];
  // Undo keeps pixel snapshots, which get heavy fast: we cap both the number of steps and the total bytes
  // (oldest go first, but the newest edit can always be undone).
  const MAX_UNDO = 25;
  const MAX_UNDO_BYTES = 200 * 1024 * 1024;
  let undoBytes = 0;

  // Current drag, in canvas pixels (not screen pixels, which differ when the image is scaled to fit).
  let dragging = false;
  let startCanvasPt = null;
  let curCanvasPt = null;

  // Short message next to the hint; clears itself unless someone replaced it in the meantime.
  function showToast(msg, duration = 2600) {
    toastMsg.textContent = msg;
    if (duration > 0) {
      setTimeout(() => {
        if (toastMsg.textContent === msg) toastMsg.textContent = '';
      }, duration);
    }
  }

  // Banner for things worth reading twice (errors, truncation). Empty text hides it.
  function showBanner(msg) {
    if (!msg) {
      noticeBanner.textContent = '';
      noticeBanner.classList.remove('visible');
      return;
    }
    noticeBanner.textContent = msg;
    noticeBanner.classList.add('visible');
  }

  // Promise wrapper for runtime.sendMessage, because Chrome likes callbacks and Firefox likes promises.
  function sendRuntimeMessage(msg) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.runtime.sendMessage(msg, (reply) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(reply);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  // Decodes one frame; we wait for onload because drawing a half-loaded image is abstract art nobody asked for.
  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(t('fpc_errDecodeFrame')));
      img.src = dataUrl;
    });
  }

  // Turns a page title into a file name that every operating system will accept.
  function sanitizeFilename(name) {
    const clean = (name || 'capture')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64);
    return clean || 'saudalabs-capture';
  }

  // domain_YYYY-MM-DD_title, so files sort by site and day and never collide.
  function buildFileBase() {
    let host = '';
    try { host = new URL(captureUrl).hostname.replace(/^www\./, ''); } catch (_) {}
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const title = sanitizeFilename(captureTitle).slice(0, 40).replace(/-$/, '');
    return [host ? sanitizeFilename(host) : '', date, title].filter(Boolean).join('_');
  }

  // Classic invisible link click. The URL is revoked a few seconds later, once the download has started.
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // Switches tool, highlights its button and swaps the hint text.
  function setActiveTool(tool) {
    activeTool = tool;
    const map = {
      blur: toolBlur,
      highlight: toolHighlight,
      callout: toolCallout,
      arrow: toolArrow,
      text: toolText,
      crop: toolCrop,
      pan: toolPan,
    };
    for (const [k, btn] of Object.entries(map)) {
      btn.classList.toggle('active', k === tool);
      btn.setAttribute('aria-pressed', k === tool ? 'true' : 'false');
    }
    canvas.classList.toggle('mode-pan', tool === 'pan');

    const hints = {
      blur: 'fpc_hintBlur',
      highlight: 'fpc_hintHighlight',
      callout: 'fpc_hintCallout',
      arrow: 'fpc_hintArrow',
      text: 'fpc_hintText',
      crop: 'fpc_hintCrop',
      pan: 'fpc_hintPan',
    };
    toolHint.textContent = t(hints[tool] || hints.blur);
  }

  function updateUndoButton() {
    btnUndo.disabled = undoStack.length === 0;
  }

  // Adds an undo entry, then trims the history by count and bytes.
  function pushUndoEntry(entry) {
    undoStack.push(entry);
    undoBytes += entry.imageData.data.length;
    // Keep at least the latest entry so the last edit can always be undone.
    while (undoStack.length > MAX_UNDO || (undoBytes > MAX_UNDO_BYTES && undoStack.length > 1)) {
      undoBytes -= undoStack.shift().imageData.data.length;
    }
    updateUndoButton();
  }

  // Saves the pixels about to be changed (clipped to the canvas).
  function pushUndoRegion(rx, ry, rw, rh) {
    const x = Math.max(0, Math.floor(rx));
    const y = Math.max(0, Math.floor(ry));
    const w = Math.max(1, Math.min(canvas.width - x, Math.ceil(rw)));
    const h = Math.max(1, Math.min(canvas.height - y, Math.ceil(rh)));
    pushUndoEntry({ rx: x, ry: y, rw: w, rh: h, imageData: ctx.getImageData(x, y, w, h) });
  }

  // Puts the saved pixels back, as if nothing happened (a crop also gets its old size back).
  function undoLast() {
    const entry = undoStack.pop();
    if (!entry) return;
    undoBytes -= entry.imageData.data.length;
    if (entry.crop) {
      canvas.width = entry.w;
      canvas.height = entry.h;
      ctx.putImageData(entry.imageData, 0, 0);
      dimsBadge.textContent = `${canvas.width} × ${canvas.height} px`;
    } else {
      ctx.putImageData(entry.imageData, entry.rx, entry.ry);
    }
    updateUndoButton();
    showToast(t('fpc_toastUndo'));
  }

  // Pixelate by replacing each block with its average colour. Blocks are at least 10 px wide,
  // so a blurred password stays a rumour.
  function applyPixelate(rx, ry, rw, rh) {
    const imgData = ctx.getImageData(rx, ry, rw, rh);
    const data = imgData.data;
    const block = Math.max(10, Math.min(20, Math.round(Math.min(rw, rh) / 7)));

    for (let by = 0; by < rh; by += block) {
      const bh = Math.min(block, rh - by);
      for (let bx = 0; bx < rw; bx += block) {
        const bw = Math.min(block, rw - bx);
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let count = 0;

        for (let py = by; py < by + bh; py += 1) {
          for (let px = bx; px < bx + bw; px += 1) {
            const idx = (py * rw + px) * 4;
            r += data[idx];
            g += data[idx + 1];
            b += data[idx + 2];
            a += data[idx + 3];
            count += 1;
          }
        }

        const avgR = Math.round(r / count);
        const avgG = Math.round(g / count);
        const avgB = Math.round(b / count);
        const avgA = Math.round(a / count);

        for (let py = by; py < by + bh; py += 1) {
          for (let px = bx; px < bx + bw; px += 1) {
            const idx = (py * rw + px) * 4;
            data[idx] = avgR;
            data[idx + 1] = avgG;
            data[idx + 2] = avgB;
            data[idx + 3] = avgA;
          }
        }
      }
    }

    ctx.putImageData(imgData, rx, ry);
  }

  // Translucent yellow marker pen with a thin edge, scaled by pixel ratio so it stays visible on sharp screens.
  function applyHighlight(rx, ry, rw, rh) {
    ctx.save();
    ctx.fillStyle = 'rgba(250, 204, 21, 0.36)';
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeStyle = 'rgba(234, 179, 8, 0.85)';
    ctx.lineWidth = Math.max(2, Math.round(2 * dprScale));
    ctx.strokeRect(rx + 1, ry + 1, Math.max(1, rw - 2), Math.max(1, rh - 2));
    ctx.restore();
  }

  // Red rectangle outline. The inset keeps the stroke inside the area you dragged.
  function applyCallout(rx, ry, rw, rh) {
    ctx.save();
    const lw = Math.max(3, Math.round(3 * dprScale));
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = lw;
    ctx.strokeRect(rx + lw / 2, ry + lw / 2, Math.max(1, rw - lw), Math.max(1, rh - lw));
    ctx.restore();
  }

  // Red arrow from the first point to the second, with a filled head.
  function applyArrow(from, to) {
    const lw = Math.max(4, Math.round(4 * dprScale));
    const head = lw * 4;
    const pad = head + lw;
    pushUndoRegion(Math.min(from.x, to.x) - pad, Math.min(from.y, to.y) - pad,
      Math.abs(to.x - from.x) + pad * 2, Math.abs(to.y - from.y) + pad * 2);
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    ctx.save();
    ctx.strokeStyle = '#ef4444';
    ctx.fillStyle = '#ef4444';
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x - Math.cos(angle) * head * 0.6, to.y - Math.sin(angle) * head * 0.6);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - head * Math.cos(angle - Math.PI / 6), to.y - head * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 6), to.y - head * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Red text with a white outline (readable on any background), placed where you clicked.
  function applyText(at) {
    const text = window.prompt(t('fpc_textPrompt'), '');
    if (!text || !text.trim()) return;
    const size = Math.max(16, Math.round(22 * dprScale));
    ctx.save();
    ctx.font = `700 ${size}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textBaseline = 'top';
    const w = ctx.measureText(text).width;
    pushUndoRegion(at.x - 4, at.y - 4, w + 12, size * 1.4 + 8);
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(3, Math.round(size / 5));
    ctx.strokeStyle = '#ffffff';
    ctx.strokeText(text, at.x, at.y);
    ctx.fillStyle = '#dc2626';
    ctx.fillText(text, at.x, at.y);
    ctx.restore();
  }

  // Cuts the canvas down to the dragged rectangle. Undo brings the whole image back.
  function applyCrop(rx, ry, rw, rh) {
    const before = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const kept = ctx.getImageData(rx, ry, rw, rh);
    pushUndoEntry({ crop: true, w: canvas.width, h: canvas.height, imageData: before });
    canvas.width = rw;
    canvas.height = rh;
    ctx.putImageData(kept, 0, 0);
    dimsBadge.textContent = `${canvas.width} × ${canvas.height} px`;
    showToast(t('fpc_toastCrop'));
  }

  // Mouse position on screen -> pixel on the canvas (the canvas is often displayed smaller than it really is).
  function clientToCanvasCoords(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const x = Math.max(0, Math.min(canvas.width, Math.round((clientX - rect.left) * scaleX)));
    const y = Math.max(0, Math.min(canvas.height, Math.round((clientY - rect.top) * scaleY)));
    return { x, y };
  }

  // The dashed rectangle that follows the mouse while dragging, drawn in display pixels.
  function updatePreviewOverlay() {
    if (!dragging || !startCanvasPt || !curCanvasPt) {
      previewBox.style.display = 'none';
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const dispScaleX = rect.width / Math.max(1, canvas.width);
    const dispScaleY = rect.height / Math.max(1, canvas.height);

    const x = Math.min(startCanvasPt.x, curCanvasPt.x) * dispScaleX;
    const y = Math.min(startCanvasPt.y, curCanvasPt.y) * dispScaleY;
    const w = Math.abs(curCanvasPt.x - startCanvasPt.x) * dispScaleX;
    const h = Math.abs(curCanvasPt.y - startCanvasPt.y) * dispScaleY;

    previewBox.style.transform = '';
    previewBox.style.transformOrigin = '';
    if (activeTool === 'text') {
      previewBox.style.display = 'none';
      return;
    }
    if (activeTool === 'arrow') {
      const sx = startCanvasPt.x * dispScaleX;
      const sy = startCanvasPt.y * dispScaleY;
      const dx = curCanvasPt.x * dispScaleX - sx;
      const dy = curCanvasPt.y * dispScaleY - sy;
      previewBox.style.display = 'block';
      previewBox.style.left = `${sx}px`;
      previewBox.style.top = `${sy - 2}px`;
      previewBox.style.width = `${Math.hypot(dx, dy)}px`;
      previewBox.style.height = '4px';
      previewBox.style.border = 'none';
      previewBox.style.background = '#ef4444';
      previewBox.style.transformOrigin = '0 50%';
      previewBox.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
      return;
    }
    previewBox.style.display = 'block';
    previewBox.style.left = `${x}px`;
    previewBox.style.top = `${y}px`;
    previewBox.style.width = `${w}px`;
    previewBox.style.height = `${h}px`;

    if (activeTool === 'blur') {
      previewBox.style.border = '2px dashed #38bdf8';
      previewBox.style.background = 'rgba(56, 189, 248, 0.18)';
    } else if (activeTool === 'highlight') {
      previewBox.style.border = '2px solid rgba(234, 179, 8, 0.9)';
      previewBox.style.background = 'rgba(250, 204, 21, 0.35)';
    } else if (activeTool === 'callout') {
      previewBox.style.border = '3px solid #ef4444';
      previewBox.style.background = 'transparent';
    } else if (activeTool === 'crop') {
      previewBox.style.border = '2px dashed #facc15';
      previewBox.style.background = 'rgba(250, 204, 21, 0.12)';
    }
  }

  // Drag handling: mousedown starts, mousemove previews, mouseup applies the tool (tiny drags are treated as accidents).
  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || activeTool === 'pan' || !canvas.width) return;
    e.preventDefault();
    dragging = true;
    startCanvasPt = clientToCanvasCoords(e.clientX, e.clientY);
    curCanvasPt = startCanvasPt;
    updatePreviewOverlay();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    curCanvasPt = clientToCanvasCoords(e.clientX, e.clientY);
    updatePreviewOverlay();
  });

  window.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    curCanvasPt = clientToCanvasCoords(e.clientX, e.clientY);
    previewBox.style.display = 'none';

    const rx = Math.max(0, Math.min(startCanvasPt.x, curCanvasPt.x));
    const ry = Math.max(0, Math.min(startCanvasPt.y, curCanvasPt.y));
    const rw = Math.min(canvas.width - rx, Math.abs(curCanvasPt.x - startCanvasPt.x));
    const rh = Math.min(canvas.height - ry, Math.abs(curCanvasPt.y - startCanvasPt.y));

    if (activeTool === 'text') {
      applyText(startCanvasPt);
      return;
    }
    if (activeTool === 'arrow') {
      if (Math.hypot(curCanvasPt.x - startCanvasPt.x, curCanvasPt.y - startCanvasPt.y) >= 8) applyArrow(startCanvasPt, curCanvasPt);
      return;
    }
    if (rw < 4 || rh < 4) return;
    if (activeTool === 'crop') {
      if (rw >= 8 && rh >= 8) applyCrop(rx, ry, rw, rh);
      return;
    }

    pushUndoRegion(rx, ry, rw, rh);
    if (activeTool === 'blur') applyPixelate(rx, ry, rw, rh);
    else if (activeTool === 'highlight') applyHighlight(rx, ry, rw, rh);
    else if (activeTool === 'callout') applyCallout(rx, ry, rw, rh);
  });

  // Ctrl/Cmd+Z, the only shortcut, and the only one you will ever need.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dragging) {
      dragging = false;
      previewBox.style.display = 'none';
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undoLast();
    }
  });

  // Toolbar wiring.
  toolBlur.addEventListener('click', () => setActiveTool('blur'));
  toolHighlight.addEventListener('click', () => setActiveTool('highlight'));
  toolCallout.addEventListener('click', () => setActiveTool('callout'));
  toolArrow.addEventListener('click', () => setActiveTool('arrow'));
  toolText.addEventListener('click', () => setActiveTool('text'));
  toolCrop.addEventListener('click', () => setActiveTool('crop'));
  toolPan.addEventListener('click', () => setActiveTool('pan'));
  btnUndo.addEventListener('click', undoLast);

  btnZoom.addEventListener('click', () => {
    fitWidth = !fitWidth;
    canvas.classList.toggle('fit-width', fitWidth);
    btnZoom.classList.toggle('active', fitWidth);
    btnZoom.textContent = t(fitWidth ? 'fpc_zoomFit' : 'fpc_zoom100');
  });

  // Exports. The JPG gets a white background first: JPEG has no transparency and would otherwise turn it black.
  btnPng.addEventListener('click', () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      downloadBlob(blob, `${buildFileBase()}.png`);
      showToast(t('fpc_toastPng'));
    }, 'image/png');
  });

  btnJpg.addEventListener('click', () => {
    const tmp = document.createElement('canvas');
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const tctx = tmp.getContext('2d');
    tctx.fillStyle = '#ffffff';
    tctx.fillRect(0, 0, tmp.width, tmp.height);
    tctx.drawImage(canvas, 0, 0);
    tmp.toBlob((blob) => {
      if (!blob) return;
      downloadBlob(blob, `${buildFileBase()}.jpg`);
      showToast(t('fpc_toastJpg'));
    }, 'image/jpeg', 0.92);
  });

  // PDF export, as A4 pages or as one long page; errors land in the banner instead of vanishing.
  btnPdf.addEventListener('click', async () => {
    btnPdf.disabled = true;
    try {
      if (!canvas.width || !canvas.height) throw new Error(t('fpc_errEmptyCanvas'));
      const mode = pdfModeSel.value === 'single' ? 'single' : 'a4';
      const { bytes, pageCount } = await pdfLib.buildPdfFromCanvas(canvas, { mode, quality: 0.92 });
      const blob = new Blob([bytes], { type: 'application/pdf' });
      downloadBlob(blob, `${buildFileBase()}.pdf`);
      showToast(pageCount === 1 ? t('fpc_toastPdfOne') : t('fpc_toastPdfMany', pageCount));
    } catch (err) {
      showBanner(t('fpc_pdfFailed', err && err.message ? err.message : err));
    } finally {
      btnPdf.disabled = false;
    }
  });

  // Clipboard access can be refused by the browser; in that case we point at the download button.
  btnCopy.addEventListener('click', async () => {
    try {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error(t('fpc_errEncodePng'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      showToast(t('fpc_toastCopied'));
    } catch (err) {
      showToast(t('fpc_toastClipboardBlocked'));
    }
  });

  btnPrint.addEventListener('click', () => {
    window.print();
  });

  // Closing or reloading with edits asks first: edits live only in this tab.
  window.addEventListener('beforeunload', (e) => {
    if (undoStack.length === 0) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // Draws the capture on the canvas. Visible mode copies one frame, region mode crops it, and full-page mode
  // places each frame at its scroll offset (scaled to device pixels) on a white page, clipped at the canvas height limit.
  async function renderCapturePayload(payload) {
    captureTitle = payload.title || 'saudalabs-capture';
    captureUrl = payload.url || '';
    document.title = `${captureTitle} – Full Page Capture`;

    const frames = payload.frames || [];
    if (frames.length === 0) {
      throw new Error(t('fpc_errNoFrames'));
    }

    const firstImg = await loadImage(frames[0].dataUrl);

    if (payload.mode === 'visible') {
      dprScale = window.devicePixelRatio || 1;
      canvas.width = firstImg.naturalWidth;
      canvas.height = firstImg.naturalHeight;
      ctx.drawImage(firstImg, 0, 0);
    } else if (payload.mode === 'region' && payload.crop) {
      const c = payload.crop;
      const scaleX = c.viewportW ? firstImg.naturalWidth / c.viewportW : c.dpr || 1;
      const scaleY = c.viewportH ? firstImg.naturalHeight / c.viewportH : c.dpr || 1;
      dprScale = scaleX;

      const sx = Math.max(0, Math.round(c.x * scaleX));
      const sy = Math.max(0, Math.round(c.y * scaleY));
      const sw = Math.max(1, Math.min(firstImg.naturalWidth - sx, Math.round(c.width * scaleX)));
      const sh = Math.max(1, Math.min(firstImg.naturalHeight - sy, Math.round(c.height * scaleY)));

      canvas.width = sw;
      canvas.height = sh;
      ctx.drawImage(firstImg, sx, sy, sw, sh, 0, 0, sw, sh);
    } else {
      const meta = payload.meta || {};
      const scaleX = meta.viewportW ? firstImg.naturalWidth / meta.viewportW : meta.dpr || 1;
      const scaleY = meta.viewportH ? firstImg.naturalHeight / meta.viewportH : meta.dpr || 1;
      dprScale = scaleX;

      const maxH = meta.maxCanvasHeightPx || 16000;
      // Inner-scroller captures keep only the scrolling panel's rectangle of every screenshot.
      const sc = meta.scroller || null;
      const srcX = sc ? Math.round(sc.x * scaleX) : 0;
      const srcY = sc ? Math.round(sc.y * scaleY) : 0;
      const targetW = sc ? Math.min(firstImg.naturalWidth - srcX, Math.round(sc.w * scaleX)) : firstImg.naturalWidth;
      const frameH = sc ? Math.min(firstImg.naturalHeight - srcY, Math.round(sc.h * scaleY)) : firstImg.naturalHeight;
      const targetH = Math.min(maxH, Math.max(frameH, Math.round((meta.scrollHeight || 0) * scaleY)));

      canvas.width = targetW;
      canvas.height = targetH;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);

      for (let i = 0; i < frames.length; i += 1) {
        // One screenshot at a time: opening all of them together can eat a gigabyte on a long page.
        const img = i ? await loadImage(frames[i].dataUrl) : firstImg;
        frames[i].dataUrl = '';
        dimsBadge.textContent = `${i + 1} / ${frames.length}`;
        const dy = Math.round((frames[i].actualY || 0) * scaleY);
        if (dy >= targetH) continue;
        const availH = Math.min(frameH, targetH - dy);
        ctx.drawImage(img, srcX, srcY, targetW, availH, 0, dy, targetW, availH);
      }

      const notes = [];
      if (meta.truncated) notes.push(t('fpc_bannerTruncated', maxH.toLocaleString()));
      if (meta.notice === 'switched') notes.push(t('fpc_bannerSwitched'));
      if (meta.notice === 'noScroll') notes.push(t('fpc_bannerNoScroll'));
      if (notes.length) showBanner(notes.join(' '));
    }

    dimsBadge.textContent = `${canvas.width} × ${canvas.height} px`;
  }

  // The background sends frames without pixels; fetch each one in its own message.
  async function fetchFrames(id, payload) {
    const frames = payload.frames || [];
    for (let i = 0; i < frames.length; i += 1) {
      if (frames[i].dataUrl) continue;
      const res = await sendRuntimeMessage({ type: 'SAUDALABS_FPC_GET_FRAME', id, index: i });
      if (!res || !res.ok || !res.dataUrl) {
        throw new Error((res && res.error) || t('fpc_errLoadCapture'));
      }
      frames[i].dataUrl = res.dataUrl;
    }
  }

  // Entry point: find the capture id in the URL, get the header and the frames from the background, then render.
  // If the background forgot the capture, extension storage may still remember it.
  async function init() {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('id');
    if (!id) {
      showBanner(t('fpc_errNoId'));
      dimsBadge.textContent = t('fpc_edReady');
      return;
    }

    document.body.inert = true; // no exporting half a page: hands off until every piece is in place
    try {
      const resp = await sendRuntimeMessage({ type: 'SAUDALABS_FPC_GET_CAPTURE', id });
      if (resp && resp.ok && resp.payload) {
        await fetchFrames(id, resp.payload);
        await renderCapturePayload(resp.payload);
        return;
      }
      if (api.storage && api.storage.local) {
        const key = `fpc_cap_${id}`;
        const stored = await api.storage.local.get(key);
        const head = stored && stored[key];
        if (head && Array.isArray(head.frames)) {
          for (let i = 0; i < head.frames.length; i += 1) {
            const fk = `${key}_f${i}`;
            const part = await api.storage.local.get(fk);
            if (!part || !part[fk]) throw new Error(t('fpc_errLoadCapture'));
            head.frames[i].dataUrl = part[fk];
          }
          await renderCapturePayload(head);
          return;
        }
      }
      throw new Error((resp && resp.error) || t('fpc_errLoadCapture'));
    } catch (err) {
      showBanner(err && err.message ? err.message : String(err));
      dimsBadge.textContent = t('fpc_edError');
    } finally {
      document.body.inert = false;
    }
  }

  applyStaticTexts();
  canvas.setAttribute('aria-label', t('fpc_canvasLabel'));
  init();

  // Congratulations, you reached the end of the editor: no pixel was harmed on the way.
})();
