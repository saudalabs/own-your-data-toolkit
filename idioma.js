// Language choice shared by every SaudaLabs extension: "auto" follows the browser, the rest is up to the reader.
// It answers the same two questions as the browser's i18n API, so the rest of the code does not notice the difference.
// Texts come from textos.js, which GERAR_PACOTES.py writes from _locales. A new folder in _locales = a new option here.
(() => {
  'use strict';
  if (globalThis.SAUDALABS_I18N) return;

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const texts = globalThis.SAUDALABS_TEXTS || {};
  const KEY = 'saudalabs_language';
  const NAMES = { en: 'English', pt_BR: 'Português (Brasil)', es: 'Español', de: 'Deutsch', hi: 'हिन्दी', fr: 'Français', zh_CN: '简体中文' };
  const listeners = [];
  const valid = (value) => (texts[value] ? value : 'auto');

  // storage.local is shared by the whole extension but answers late; localStorage answers at once, so it keeps a copy.
  let choice = 'auto';
  let picked = false; // a choice made while the storage was still answering wins over the old one
  try { choice = valid(localStorage.getItem(KEY)); } catch (_) {}

  function apply(value) {
    const next = valid(value);
    if (next === choice) return;
    choice = next;
    try { localStorage.setItem(KEY, next); } catch (_) {}
    for (const fn of listeners) { try { fn(); } catch (err) { console.error(err); } }
  }

  const store = api.storage && api.storage.local;
  if (store) {
    store.get(KEY).then((data) => { if (!picked) apply(data[KEY]); }).catch(() => {});
    api.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes[KEY]) apply(changes[KEY].newValue); });
  }

  globalThis.SAUDALABS_I18N = {
    getMessage(key, values = []) {
      if (choice === 'auto') return api.i18n.getMessage(key, values);
      const msg = texts[choice][key] || (texts.en && texts.en[key]) || '';
      return msg.replace(/\$(\d)/g, (_, n) => (values[n - 1] === undefined ? '' : values[n - 1]));
    },
    getUILanguage: () => (choice === 'auto' ? api.i18n.getUILanguage() : choice.replace('_', '-')),
    onChange: (fn) => listeners.push(fn),
    // The menu itself. Every language is written in its own name, so nobody gets stuck in one they cannot read.
    picker() {
      const select = document.createElement('select');
      select.className = 'saudalabs-language';
      select.title = 'Language / Idioma';
      select.setAttribute('aria-label', select.title);
      select.style.cssText = 'font:inherit;color:inherit;background:transparent;border:1px solid currentColor;border-radius:6px;padding:3px 6px;height:auto;width:auto;max-width:170px;margin:0;cursor:pointer';
      for (const value of ['auto', ...Object.keys(texts)]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value === 'auto' ? '🌐 Auto' : NAMES[value] || value;
        option.style.cssText = 'color:#111;background:#fff';
        select.append(option);
      }
      select.value = choice;
      select.addEventListener('change', () => {
        const value = select.value;
        picked = true;
        if (store) store.set({ [KEY]: value });
        apply(value);
      });
      return select;
    },
  };
})();
