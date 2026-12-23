// Runs next to X's own code, because only there can we see where a video really lives.
// X plays videos in small pieces; the complete MP4 address sits in the player's settings, inside React.
// We copy that address onto the <video> tag and touch nothing else. No requests, no data kept.
(() => {
  'use strict';
  const MP4 = /^https:\/\/video\.twimg\.com\/[^"\s]+\.mp4(?:\?|$)/;
  const pixels = (url) => { const m = url.match(/\/(\d+)x(\d+)\//); return m ? m[1] * m[2] : 0; };

  // Collects MP4 addresses in one settings object, a few levels deep.
  function collect(value, depth, seen, found) {
    if (typeof value === 'string') { if (MP4.test(value)) found.add(value); return; }
    if (!value || typeof value !== 'object' || depth < 0 || seen.size > 3000 || seen.has(value) || value instanceof Node) return;
    seen.add(value);
    for (const key of Object.keys(value)) {
      if (key === 'children' || key === '_owner' || key[0] === '$') continue;
      try { collect(value[key], depth - 1, seen, found); } catch (_) {}
    }
  }

  function findMp4(video) {
    if (MP4.test(video.currentSrc || video.src)) return video.currentSrc || video.src; // GIFs
    const key = Object.keys(video).concat(Object.keys(video.parentElement || {})).find((k) => k.startsWith('__reactFiber'));
    let fiber = key && (video[key] || video.parentElement[key]);
    for (let i = 0; fiber && i < 30; i++, fiber = fiber.return) {
      if (typeof fiber.type === 'string' && fiber.type === 'article') break; // past the post: this would be someone else's video
      const found = new Set();
      collect(fiber.memoizedProps, 5, new Set(), found);
      if (found.size) return [...found].sort((a, b) => pixels(b) - pixels(a))[0];
    }
    return '';
  }

  document.addEventListener('saudalabs-find-videos', () => {
    document.querySelectorAll('article video').forEach((video) => {
      const poster = video.poster || '';
      if (video.dataset.saudalabsFor === poster && video.dataset.saudalabsMp4) return;
      video.dataset.saudalabsFor = poster;
      video.dataset.saudalabsMp4 = findMp4(video);
    });
  });
})();
