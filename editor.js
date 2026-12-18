(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;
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
  const btnUndo = document.getElementById('btnUndo');
  const btnZoom = document.getElementById('btnZoom');

  const btnPng = document.getElementById('btnPng');
  const btnJpg = document.getElementById('btnJpg');
  const btnPdf = document.getElementById('btnPdf');
  const pdfModeSel = document.getElementById('pdfMode');
  const btnCopy = document.getElementById('btnCopy');
  const btnPrint = document.getElementById('btnPrint');

  let activeTool = 'blur';
  let fitWidth = true;
  let captureTitle = 'full-page-capture';
  let dprScale = 1;
  const undoStack = [];
  const MAX_UNDO = 25;

  let dragging = false;
  let startCanvasPt = null;
  let curCanvasPt = null;

  function showToast(msg, duration = 2600) {
    toastMsg.textContent = msg;
    if (duration > 0) {
      setTimeout(() => {
        if (toastMsg.textContent === msg) toastMsg.textContent = '';
      }, duration);
    }
  }

  function showBanner(msg) {
    if (!msg) {
      noticeBanner.textContent = '';
      noticeBanner.classList.remove('visible');
      return;
    }
    noticeBanner.textContent = msg;
    noticeBanner.classList.add('visible');
  }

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

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to decode captured image frame.'));
      img.src = dataUrl;
    });
  }

  function sanitizeFilename(name) {
    const clean = (name || 'capture')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64);
    return clean || 'saudalabs-capture';
  }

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

  function setActiveTool(tool) {
    activeTool = tool;
    const map = {
      blur: toolBlur,
      highlight: toolHighlight,
      callout: toolCallout,
      pan: toolPan,
    };
    for (const [k, btn] of Object.entries(map)) {
      btn.classList.toggle('active', k === tool);
    }
    canvas.classList.toggle('mode-pan', tool === 'pan');

    const hints = {
      blur: 'Drag any rectangle on the image to pixelate sensitive info (passwords, emails, prices). 100% local & free.',
      highlight: 'Drag a translucent yellow highlight over key text or numbers.',
      callout: 'Drag a crisp red callout border to draw attention to bugs or UI details.',
      pan: 'View mode active — switch to Blur, Highlight, or Red Box to annotate.',
    };
    toolHint.textContent = hints[tool] || hints.blur;
  }

  function updateUndoButton() {
    btnUndo.disabled = undoStack.length === 0;
  }

  function pushUndoRegion(rx, ry, rw, rh) {
    const imageData = ctx.getImageData(rx, ry, rw, rh);
    undoStack.push({ rx, ry, rw, rh, imageData });
    if (undoStack.length > MAX_UNDO) {
      undoStack.shift();
    }
    updateUndoButton();
  }

  function undoLast() {
    const entry = undoStack.pop();
    if (!entry) return;
    ctx.putImageData(entry.imageData, entry.rx, entry.ry);
    updateUndoButton();
    showToast('Undid last edit');
  }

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

  function applyHighlight(rx, ry, rw, rh) {
    ctx.save();
    ctx.fillStyle = 'rgba(250, 204, 21, 0.36)';
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeStyle = 'rgba(234, 179, 8, 0.85)';
    ctx.lineWidth = Math.max(2, Math.round(2 * dprScale));
    ctx.strokeRect(rx + 1, ry + 1, Math.max(1, rw - 2), Math.max(1, rh - 2));
    ctx.restore();
  }

  function applyCallout(rx, ry, rw, rh) {
    ctx.save();
    const lw = Math.max(3, Math.round(3 * dprScale));
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = lw;
    ctx.strokeRect(rx + lw / 2, ry + lw / 2, Math.max(1, rw - lw), Math.max(1, rh - lw));
    ctx.restore();
  }

  function clientToCanvasCoords(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const x = Math.max(0, Math.min(canvas.width, Math.round((clientX - rect.left) * scaleX)));
    const y = Math.max(0, Math.min(canvas.height, Math.round((clientY - rect.top) * scaleY)));
    return { x, y };
  }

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
    }
  }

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

    if (rw < 4 || rh < 4) return;

    pushUndoRegion(rx, ry, rw, rh);
    if (activeTool === 'blur') applyPixelate(rx, ry, rw, rh);
    else if (activeTool === 'highlight') applyHighlight(rx, ry, rw, rh);
    else if (activeTool === 'callout') applyCallout(rx, ry, rw, rh);
  });

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undoLast();
    }
  });

  toolBlur.addEventListener('click', () => setActiveTool('blur'));
  toolHighlight.addEventListener('click', () => setActiveTool('highlight'));
  toolCallout.addEventListener('click', () => setActiveTool('callout'));
  toolPan.addEventListener('click', () => setActiveTool('pan'));
  btnUndo.addEventListener('click', undoLast);

  btnZoom.addEventListener('click', () => {
    fitWidth = !fitWidth;
    canvas.classList.toggle('fit-width', fitWidth);
    btnZoom.classList.toggle('active', fitWidth);
    btnZoom.textContent = fitWidth ? 'Fit Width' : '100% Zoom';
  });

  btnPng.addEventListener('click', () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      downloadBlob(blob, `${sanitizeFilename(captureTitle)}.png`);
      showToast('PNG downloaded');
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
      downloadBlob(blob, `${sanitizeFilename(captureTitle)}.jpg`);
      showToast('JPG downloaded (92% quality)');
    }, 'image/jpeg', 0.92);
  });

  btnPdf.addEventListener('click', () => {
    try {
      const mode = pdfModeSel.value === 'single' ? 'single' : 'a4';
      const { bytes, pageCount } = pdfLib.buildPdfFromCanvas(canvas, { mode, quality: 0.92 });
      const blob = new Blob([bytes], { type: 'application/pdf' });
      downloadBlob(blob, `${sanitizeFilename(captureTitle)}.pdf`);
      showToast(`PDF downloaded (${pageCount} ${pageCount === 1 ? 'page' : 'pages'})`);
    } catch (err) {
      showBanner(`PDF export failed: ${err && err.message ? err.message : err}`);
    }
  });

  btnCopy.addEventListener('click', async () => {
    try {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('Could not encode PNG.');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      showToast('Image copied to clipboard!');
    } catch (err) {
      showToast('Clipboard blocked — use Download PNG');
    }
  });

  btnPrint.addEventListener('click', () => {
    window.print();
  });

  async function renderCapturePayload(payload) {
    captureTitle = payload.title || 'saudalabs-capture';
    document.title = `${captureTitle} – Full Page Capture`;

    const frames = payload.frames || [];
    if (frames.length === 0) {
      throw new Error('No screenshot frames found.');
    }

    const images = await Promise.all(frames.map((f) => loadImage(f.dataUrl)));
    const firstImg = images[0];

    if (payload.mode === 'visible') {
      dprScale = (payload.meta && payload.meta.dpr) || 1;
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
      const targetW = firstImg.naturalWidth;
      const targetH = Math.min(maxH, Math.max(firstImg.naturalHeight, Math.round((meta.scrollHeight || 0) * scaleY)));

      canvas.width = targetW;
      canvas.height = targetH;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);

      for (let i = 0; i < frames.length; i += 1) {
        const img = images[i];
        const dy = Math.round((frames[i].actualY || 0) * scaleY);
        if (dy >= targetH) continue;
        const availH = Math.min(img.naturalHeight, targetH - dy);
        ctx.drawImage(img, 0, 0, img.naturalWidth, availH, 0, dy, targetW, availH);
      }

      if (meta.truncated) {
        showBanner(
          `Page exceeded safe browser canvas height limit (~${maxH.toLocaleString()} px). Top portion was captured cleanly without crashing.`
        );
      }
    }

    dimsBadge.textContent = `${canvas.width} × ${canvas.height} px`;
  }

  async function init() {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('id');
    if (!id) {
      showBanner('No capture ID specified. Click the extension icon on any webpage to capture.');
      dimsBadge.textContent = 'Ready';
      return;
    }

    try {
      const resp = await sendRuntimeMessage({ type: 'SAUDALABS_FPC_GET_CAPTURE', id });
      if (resp && resp.ok && resp.payload) {
        if (api.storage && api.storage.local) {
          api.storage.local.remove(`fpc_cap_${id}`).catch(() => {});
        }
        await renderCapturePayload(resp.payload);
        return;
      }
      if (api.storage && api.storage.local) {
        const key = `fpc_cap_${id}`;
        const stored = await api.storage.local.get(key);
        if (stored && stored[key]) {
          await api.storage.local.remove(key).catch(() => {});
          await renderCapturePayload(stored[key]);
          return;
        }
      }
      throw new Error((resp && resp.error) || 'Could not load capture.');
    } catch (err) {
      showBanner(err && err.message ? err.message : String(err));
      dimsBadge.textContent = 'Error';
    }
  }

  init();
})();
