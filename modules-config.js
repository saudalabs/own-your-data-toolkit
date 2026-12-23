// The catalogue of modules shown in the popup. Each one lists the sites it needs (origins), where its script runs
// (matches) and which message opens its panel. Add a module here and the popup and background pick it up.
(() => {
  'use strict';

  const MODULES = [
    {
      key: 'instagram',
      scriptId: 'saudalabs-instagram',
      name: 'Instagram Top Posts',
      subtitleKey: 'kit_subInstagram',
      badge: 'IG',
      accent: '#ec4899',
      file: 'modules/instagram.js',
      openMessage: 'SAUDALABS_IG_OPEN',
      origins: ['https://www.instagram.com/*'],
      matches: ['https://www.instagram.com/*'],
      homeUrl: 'https://www.instagram.com/',
    },
    {
      key: 'youtube',
      scriptId: 'saudalabs-youtube',
      name: 'YouTube Transcripts',
      subtitleKey: 'kit_subYoutube',
      badge: 'YT',
      accent: '#f43f5e',
      file: 'modules/youtube.js',
      openMessage: 'SAUDALABS_YT_OPEN',
      origins: ['https://www.youtube.com/*', 'https://m.youtube.com/*'],
      matches: ['https://www.youtube.com/*', 'https://m.youtube.com/*'],
      homeUrl: 'https://www.youtube.com/',
    },
    {
      key: 'x_bookmarks',
      scriptId: 'saudalabs-x-bookmarks',
      name: 'X Bookmarks Export',
      subtitleKey: 'kit_subXBookmarks',
      badge: 'X',
      accent: '#38bdf8',
      file: 'modules/x_bookmarks.js',
      pageFile: 'modules/x_page_video.js', // runs inside the page itself, to find the address of each video
      openMessage: 'SAUDALABS_XBM_OPEN',
      origins: ['https://x.com/*', 'https://twitter.com/*'],
      matches: ['https://x.com/*', 'https://twitter.com/*'],
      homeUrl: 'https://x.com/i/bookmarks',
    },
    {
      key: 'ai_chat',
      scriptId: 'saudalabs-ai-chat',
      name: 'AI Chat Exporter',
      subtitleKey: 'kit_subAiChat',
      badge: 'AI',
      accent: '#8b5cf6',
      file: 'modules/ai_chat.js',
      openMessage: 'SAUDALABS_AI_OPEN',
      // 'any': the module works with whichever of these sites you granted (one is enough), instead of needing all.
      originsMode: 'any',
      // Asked when you switch the module on. x.com is NOT in it: it is only requested when you open Grok on X,
      // because host access is granted per host, not per path.
      coreOrigins: [
        'https://chatgpt.com/*',
        'https://chat.openai.com/*',
        'https://claude.ai/*',
        'https://gemini.google.com/*',
        'https://grok.com/*',
        'https://www.perplexity.ai/*',
      ],
      origins: [
        'https://chatgpt.com/*',
        'https://chat.openai.com/*',
        'https://claude.ai/*',
        'https://gemini.google.com/*',
        'https://grok.com/*',
        'https://x.com/*',
        'https://www.perplexity.ai/*',
      ],
      matches: [
        'https://chatgpt.com/*',
        'https://chat.openai.com/*',
        'https://claude.ai/*',
        'https://gemini.google.com/*',
        'https://grok.com/*',
        'https://x.com/i/grok*',
        'https://www.perplexity.ai/*',
      ],
      homeUrl: 'https://chatgpt.com/',
    },
    {
      key: 'full_page_capture',
      scriptId: 'saudalabs-full-page-capture',
      name: 'Full Page Capture',
      subtitleKey: 'kit_subCapture',
      badge: 'CAP',
      accent: '#06b6d4',
      // Needs no host access: it works on the active tab only, at the user's click.
      alwaysActiveTab: true,
      origins: [],
      matches: [],
    },
  ];

  // Turns an extension match pattern such as https://x.com/* into a regular expression.
  function matchPatternToRegex(pattern) {
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    return new RegExp('^' + escaped + '$');
  }

  // The host pattern a content-script match belongs to: https://x.com/i/grok* -> https://x.com/*
  function originOfMatch(pattern) {
    const m = /^(\*|https?):\/\/([^/]+)\//.exec(pattern);
    return m ? `${m[1]}://${m[2]}/*` : pattern;
  }

  // Does this URL fall under any of the patterns?
  function urlMatchesPatterns(url, patterns) {
    if (!url || typeof url !== 'string') return false;
    return patterns.some((pat) => matchPatternToRegex(pat).test(url));
  }

  globalThis.SAUDALABS_TOOLKIT_MODULES = MODULES;
  globalThis.SAUDALABS_URL_MATCHES = urlMatchesPatterns;
  globalThis.SAUDALABS_ORIGIN_OF_MATCH = originOfMatch;

  // End of the catalogue: five modules, zero surprises. Congratulations on reading a config file to the end.
})();
