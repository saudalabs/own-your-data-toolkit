(() => {
  'use strict';

  const MODULES = [
    {
      key: 'instagram',
      scriptId: 'saudalabs-instagram',
      name: 'Instagram Top Posts',
      subtitle: 'Sort profiles by likes, comments & views · CSV/JSON',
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
      subtitle: 'Search, copy & export TXT, Markdown & SRT',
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
      subtitle: 'Search, filter & export /i/bookmarks & /i/history',
      badge: 'X',
      accent: '#38bdf8',
      file: 'modules/x_bookmarks.js',
      openMessage: 'SAUDALABS_XBM_OPEN',
      origins: ['https://x.com/*', 'https://twitter.com/*'],
      matches: ['https://x.com/*', 'https://twitter.com/*'],
      homeUrl: 'https://x.com/i/bookmarks',
    },
    {
      key: 'ai_chat',
      scriptId: 'saudalabs-ai-chat',
      name: 'AI Chat Exporter',
      subtitle: 'ChatGPT, Claude, Gemini, Grok & Perplexity',
      badge: 'AI',
      accent: '#8b5cf6',
      file: 'modules/ai_chat.js',
      openMessage: 'SAUDALABS_AI_OPEN',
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
      subtitle: 'Entire page, visible, region · PNG/JPG/PDF + Blur',
      badge: 'CAP',
      accent: '#06b6d4',
      alwaysActiveTab: true,
      origins: [],
      matches: [],
    },
  ];

  function matchPatternToRegex(pattern) {
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    return new RegExp('^' + escaped + '$');
  }

  function urlMatchesPatterns(url, patterns) {
    if (!url || typeof url !== 'string') return false;
    return patterns.some((pat) => matchPatternToRegex(pat).test(url));
  }

  globalThis.SAUDALABS_TOOLKIT_MODULES = MODULES;
  globalThis.SAUDALABS_URL_MATCHES = urlMatchesPatterns;
})();
