# Own Your Data – SaudaLabs Modular Toolkit (Chromium MV3)

![Privacy: 100% Local](https://img.shields.io/badge/privacy-100%25%20local-2ea44f)
![Manifest: MV3](https://img.shields.io/badge/manifest-v3-blue)
![Optional Permissions](https://img.shields.io/badge/host%20permissions-opt--in%20only-2ea44f)
![License: MIT](https://img.shields.io/badge/license-MIT-lightgrey)

One lightweight, modular Chromium (Chrome / Brave / Edge / Arc / Vivaldi) extension that bundles **all 5 SaudaLabs privacy-first utilities** behind clean **ON / OFF toggles** — so your browser toolbar stays clutter-free and you only grant site access to the exact modules you switch on.

## Included Modules (Toggle Individually)

1. **Full Page Capture – PNG, JPG & PDF** — scrolling full-page, visible, or region screenshots + built-in offline Blur/Annotate editor + pure-JS multi-page PDF export (`activeTab` only).
2. **YouTube Transcript Exporter** — keyword search, clickable timestamps, Copy Clean, and TXT / Markdown / SRT export.
3. **AI Chat Exporter** — batch export conversations from ChatGPT, Claude, Gemini, Perplexity, and DeepSeek to Markdown / JSON / HTML.
4. **Bookmarks Search & Export for X (Twitter)** — instant local search, media/author filters, and JSON / CSV / Markdown export.
5. **Top Posts for Instagram** — sort profile posts & Reels by likes, comments, or views and filter captions locally.

## Privacy-First Architecture

- **Zero mandatory host permissions on install**: every site module uses Manifest V3 `optional_host_permissions` and only asks for access to its specific domain when you toggle it ON.
- **Access is given back**: switching a module OFF removes its site access, except for sites another active module still needs. AI Chat Exporter lists `x.com` because Grok lives at `x.com/i/grok`, and Chrome grants access per host, so X Bookmarks Export shares that grant.
- **100% local execution**: zero external API calls, zero telemetry, zero accounts, zero paywalls.

## Load Unpacked in Chrome / Brave / Edge

1. Clone or download this repository.
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select this folder.

## More Free Open-Source Tools by SaudaLabs

- [Top Posts for Instagram – Sort & Search](https://addons.mozilla.org/en-US/firefox/addon/top-posts-for-instagram/)
- [YouTube Transcript Exporter – Copy & SRT](https://addons.mozilla.org/en-US/firefox/addon/youtube-transcript-exporter/)
- [Bookmarks Search & Export for X (Twitter)](https://addons.mozilla.org/en-US/firefox/addon/x-bookmarks-search-export/)
- [AI Chat Exporter – ChatGPT, Claude & Gemini](https://addons.mozilla.org/en-US/firefox/addon/ai-chat-exporter-saudalabs/)
- [Full Page Capture – PNG, JPG & PDF](https://addons.mozilla.org/en-US/firefox/addon/full-page-capture-png-jpg-pdf/)

Built by **SaudaLabs** — 100% free, local, zero-tracking tools that let you own your data.
Want a new feature or a brand-new free extension? [Support or request on Ko-fi](https://ko-fi.com/saudalabs) · [Free DMCA-safe music (WAV + MIDI) on Gumroad](https://saudalabs.gumroad.com)
