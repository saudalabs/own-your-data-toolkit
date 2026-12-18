// A tiny PDF writer with no dependencies: each page is one JPEG image placed on a blank sheet.
// Not pretty inside, but it opens everywhere, which is rather the point of a PDF.
((root) => {
  'use strict';

  // Base64 -> bytes. Uses atob in the browser and Buffer in Node, which lets the tests run without a browser.
  function base64ToBytes(b64) {
    if (typeof atob === 'function') {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i) & 0xff;
      }
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(b64, 'base64'));
    }
    throw new Error('No base64 decoder available');
  }

  // PDF structure is plain ASCII, so a char code is a byte.
  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i += 1) {
      out[i] = str.charCodeAt(i) & 0xff;
    }
    return out;
  }

  // Glues the pieces together into one buffer.
  function concatChunks(chunks, totalLen) {
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      out.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return out;
  }

  /**
   * Assemble a valid PDF 1.4 binary document from JPEG page descriptors.
   * Pure JS, zero external dependencies, exact byte-offset xref table.
   *
   * @param {Array<{
   *   pageWidthPt: number,
   *   pageHeightPt: number,
   *   drawX: number,
   *   drawY: number,
   *   drawWidthPt: number,
   *   drawHeightPt: number,
   *   imgWidthPx: number,
   *   imgHeightPx: number,
   *   jpegBytes: Uint8Array
   * }>} pages
   * @returns {Uint8Array}
   */
  function assemblePdf(pages) {
    if (!Array.isArray(pages) || pages.length === 0) {
      throw new Error('At least one page is required to build a PDF');
    }

    const chunks = [];
    let byteLen = 0;

    function pushBytes(u8) {
      chunks.push(u8);
      byteLen += u8.length;
    }

    function pushAscii(str) {
      pushBytes(asciiBytes(str));
    }

    // Header + binary marker bytes
    pushAscii('%PDF-1.4\n');
    pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    // Object numbering:
    // 1 = Catalog
    // 2 = Pages
    // Per page i (0-based):
    //   pageObj = 3 + i * 3
    //   contentObj = 4 + i * 3
    //   imageObj = 5 + i * 3
    const totalObjects = 2 + pages.length * 3;
    const offsets = new Array(totalObjects + 1).fill(0);

    // 1: Catalog
    offsets[1] = byteLen;
    pushAscii('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    // 2: Pages
    const kidsRefs = pages.map((_, idx) => `${3 + idx * 3} 0 R`).join(' ');
    offsets[2] = byteLen;
    pushAscii(`2 0 obj\n<< /Type /Pages /Kids [${kidsRefs}] /Count ${pages.length} >>\nendobj\n`);

    for (let i = 0; i < pages.length; i += 1) {
      const p = pages[i];
      const pageObjId = 3 + i * 3;
      const contentObjId = 4 + i * 3;
      const imageObjId = 5 + i * 3;
      const imName = `/Im${i}`;

      const contentStream =
        `q\n${p.drawWidthPt.toFixed(2)} 0 0 ${p.drawHeightPt.toFixed(2)} ` +
        `${p.drawX.toFixed(2)} ${p.drawY.toFixed(2)} cm\n${imName} Do\nQ\n`;
      const contentBytes = asciiBytes(contentStream);

      // Page Object
      offsets[pageObjId] = byteLen;
      pushAscii(
        `${pageObjId} 0 obj\n` +
          `<< /Type /Page /Parent 2 0 R ` +
          `/MediaBox [0 0 ${p.pageWidthPt.toFixed(2)} ${p.pageHeightPt.toFixed(2)}] ` +
          `/Resources << /XObject << ${imName} ${imageObjId} 0 R >> >> ` +
          `/Contents ${contentObjId} 0 R >>\nendobj\n`
      );

      // Content Stream Object
      offsets[contentObjId] = byteLen;
      pushAscii(
        `${contentObjId} 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`
      );
      pushBytes(contentBytes);
      pushAscii('\nendstream\nendobj\n');

      // Image XObject (DCTDecode JPEG)
      offsets[imageObjId] = byteLen;
      pushAscii(
        `${imageObjId} 0 obj\n` +
          `<< /Type /XObject /Subtype /Image ` +
          `/Width ${p.imgWidthPx} /Height ${p.imgHeightPx} ` +
          `/ColorSpace /DeviceRGB /BitsPerComponent 8 ` +
          `/Filter /DCTDecode /Length ${p.jpegBytes.length} >>\nstream\n`
      );
      pushBytes(p.jpegBytes);
      pushAscii('\nendstream\nendobj\n');
    }

    // Cross-reference table: the PDF's index of byte offsets. One wrong digit and viewers
    // shrug and 'repair' the file, so offsets are recorded exactly as each object is written.
    const xrefStart = byteLen;
    pushAscii(`xref\n0 ${totalObjects + 1}\n`);
    pushAscii('0000000000 65535 f \n');
    for (let objId = 1; objId <= totalObjects; objId += 1) {
      const padded = String(offsets[objId]).padStart(10, '0');
      pushAscii(`${padded} 00000 n \n`);
    }

    pushAscii(
      `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\n` +
        `startxref\n${xrefStart}\n%%EOF\n`
    );

    return concatChunks(chunks, byteLen);
  }

  // Copies a horizontal slice of the canvas onto white (JPEG has no alpha) and returns it as JPEG bytes.
  function canvasSliceToJpeg(sourceCanvas, sx, sy, sw, sh, quality) {
    const tmp = document.createElement('canvas');
    tmp.width = sw;
    tmp.height = sh;
    const ctx = tmp.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    const dataUrl = tmp.toDataURL('image/jpeg', quality);
    const b64 = dataUrl.split(',')[1];
    return base64ToBytes(b64);
  }

  /**
   * Build a PDF Uint8Array directly from an HTML5 Canvas.
   * Supports 'a4' (multi-page A4 fit-width) or 'single' (continuous page).
   */
  function buildPdfFromCanvas(sourceCanvas, options = {}) {
    const mode = options.mode === 'single' ? 'single' : 'a4';
    const quality = typeof options.quality === 'number' ? options.quality : 0.92;
    const imgW = sourceCanvas.width;
    const imgH = sourceCanvas.height;

    if (!imgW || !imgH) {
      throw new Error('Cannot export empty canvas to PDF');
    }

    const pages = [];

    if (mode === 'single') {
      const MAX_PDF_DIM = 14400;
      let pageW = 595.28;
      let pageH = pageW * (imgH / imgW);
      if (pageH > MAX_PDF_DIM) {
        const scale = MAX_PDF_DIM / pageH;
        pageW *= scale;
        pageH = MAX_PDF_DIM;
      }
      const jpegBytes = canvasSliceToJpeg(sourceCanvas, 0, 0, imgW, imgH, quality);
      pages.push({
        pageWidthPt: pageW,
        pageHeightPt: pageH,
        drawX: 0,
        drawY: 0,
        drawWidthPt: pageW,
        drawHeightPt: pageH,
        imgWidthPx: imgW,
        imgHeightPx: imgH,
        jpegBytes,
      });
    } else {
      const PAGE_W = 595.28;
      const PAGE_H = 841.89;
      const MARGIN = 16;
      const contentW = PAGE_W - MARGIN * 2;
      const contentH = PAGE_H - MARGIN * 2;
      const slicePxH = Math.max(1, Math.floor(imgW * (contentH / contentW)));

      for (let sy = 0; sy < imgH; sy += slicePxH) {
        const curH = Math.min(slicePxH, imgH - sy);
        const drawH = contentW * (curH / imgW);
        const drawY = PAGE_H - MARGIN - drawH;
        const jpegBytes = canvasSliceToJpeg(sourceCanvas, 0, sy, imgW, curH, quality);
        pages.push({
          pageWidthPt: PAGE_W,
          pageHeightPt: PAGE_H,
          drawX: MARGIN,
          drawY,
          drawWidthPt: contentW,
          drawHeightPt: drawH,
          imgWidthPx: imgW,
          imgHeightPx: curH,
          jpegBytes,
        });
      }
    }

    return {
      bytes: assemblePdf(pages),
      pageCount: pages.length,
    };
  }

  // Browser: available as SAUDALABS_PDF_EXPORT. Node: via require(), mostly for testing.
  const exported = {
    assemblePdf,
    buildPdfFromCanvas,
    base64ToBytes,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  root.SAUDALABS_PDF_EXPORT = exported;

  // The end of the file: every byte accounted for, and you read all of them. Congratulations!
})(typeof globalThis !== 'undefined' ? globalThis : this);
