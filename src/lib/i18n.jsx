// LanguageProvider + useI18n() + LangSwitcher — offline-first and code-split.
// Only the default catalog (en) ships in the main bundle; every other locale
// is lazy-loaded via dynamic import(), then cached in localStorage so a rural
// PHC stays fully offline after the first visit in that language. The active
// language drives <html lang> and <html dir> (rtl for Urdu).
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import en from '../locales/en.json' with { type: 'json' };
import {
  SUPPORTED_LANGUAGES, DEFAULT_LANG, LANG_STORAGE_KEY, LOCALE_CACHE_PREFIX,
  languageFor, localeFor, dirFor, fallbackChainFor, storedLang,
  createTranslator, encodeLocaleCache, decodeLocaleCache,
} from './i18n.js';

/* Static loader map — each entry becomes its own lazy chunk via Vite.
 * All 14 registry languages ship a catalog: en (bundled) + hi, mr, hne, bn,
 * te, ta, gu, kn, ml, or, pa, as, ur as on-demand chunks. */
const LOADERS = {
  hi: () => import('../locales/hi.json'),
  mr: () => import('../locales/mr.json'),
  hne: () => import('../locales/hne.json'),
  bn: () => import('../locales/bn.json'),
  te: () => import('../locales/te.json'),
  ta: () => import('../locales/ta.json'),
  gu: () => import('../locales/gu.json'),
  kn: () => import('../locales/kn.json'),
  ml: () => import('../locales/ml.json'),
  or: () => import('../locales/or.json'),
  pa: () => import('../locales/pa.json'),
  as: () => import('../locales/as.json'),
  ur: () => import('../locales/ur.json'),
};

/** Memory cache of loaded dictionaries (survives language switching). */
const memory = new Map([[DEFAULT_LANG, en]]);

/** Resolve a locale dictionary: memory → localStorage cache → lazy chunk.
 *  The loaded catalog is persisted back to localStorage for offline reuse. */
export async function loadLocaleDict(lang) {
  if (memory.has(lang)) return memory.get(lang);
  if (typeof window !== 'undefined') {
    let cached = null;
    try { cached = decodeLocaleCache(window.localStorage?.getItem?.(LOCALE_CACHE_PREFIX + lang)); }
    catch { /* private mode */ }
    if (cached) { memory.set(lang, cached); return cached; }
  }
  const loader = LOADERS[lang];
  if (!loader) return null;
  const mod = await loader();
  const dict = mod && mod.default ? mod.default : mod;
  memory.set(lang, dict);
  try { window?.localStorage?.setItem?.(LOCALE_CACHE_PREFIX + lang, encodeLocaleCache(dict)); } catch { /* quota/private mode */ }
  return dict;
}

const LanguageContext = createContext(null);

export function LanguageProvider({ children }) {
  const [lang, setLangState] = useState(() => storedLang(typeof window !== 'undefined' ? window.localStorage : null));
  const [dicts, setDicts] = useState(() => ({ [DEFAULT_LANG]: en }));

  const setLang = useCallback((next) => {
    if (!languageFor(next)) return;
    setLangState(next);
    try { window?.localStorage?.setItem(LANG_STORAGE_KEY, next); } catch { /* private mode */ }
  }, []);

  // Lazy-load the active non-default locale AND its fallback-chain locales
  // (e.g. hne needs hi loaded too, or its chain would land on English).
  // StrictMode double-invokes this effect on mount; each run carries its own
  // cancelled flag, so the authoritative (last) run always applies the dicts.
  // loadLocaleDict memoizes, so duplicate parallel loads are cheap.
  useEffect(() => {
    const toLoad = [lang, ...fallbackChainFor(lang)]
      .filter(l => l !== DEFAULT_LANG && !dicts[l]);
    if (!toLoad.length) return undefined;
    let cancelled = false;
    Promise.all(toLoad.map(l => loadLocaleDict(l).then(d => [l, d]).catch(() => [l, null])))
      .then(entries => {
        if (cancelled) return;
        setDicts(prev => {
          let next = prev;
          for (const [l, d] of entries) {
            if (d && !next[l]) next = { ...next, [l]: d };
          }
          return next === prev ? prev : next;
        });
      });
    return () => { cancelled = true; };
  }, [lang, dicts]);

  // Keep <html lang> and <html dir> in sync for a11y, fonts and RTL mirroring.
  useEffect(() => {
    try {
      document.documentElement.lang = lang;
      document.documentElement.dir = dirFor(lang);
    } catch { /* SSR guard */ }
  }, [lang]);

  const t = useMemo(
    () => createTranslator(dicts, lang, { fallbackChain: fallbackChainFor(lang) }),
    [dicts, lang],
  );
  const value = useMemo(() => ({
    lang,
    setLang,
    t,
    locale: localeFor(lang),
    dir: dirFor(lang),
    /** false while a lazy locale is still loading (t() falls back meanwhile). */
    localeReady: lang === DEFAULT_LANG || Boolean(dicts[lang]),
  }), [lang, setLang, t, dicts]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

/** { lang, setLang, t(key, vars, fallback?), locale, dir, localeReady } */
export function useI18n() {
  const ctx = useContext(LanguageContext);
  if (!ctx) throw new Error('useI18n must be used inside <LanguageProvider>');
  return ctx;
}

/** Locale-aware date formatter bound to the active language. */
export function useDateFmt() {
  const { locale } = useI18n();
  return useCallback(ts => (ts
    ? new Date(ts).toLocaleString(locale, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '—'), [locale]);
}

/** Accessible language dropdown showing each language in its native script
 *  (e.g. हिन्दी (Hindi), தமிழ் (Tamil)). Mirrors <html dir> for Urdu. */
export function LangSwitcher({ className = '' }) {
  const { lang, setLang, t, localeReady } = useI18n();
  return (
    <select
      className={`lang-switcher${className ? ` ${className}` : ''}`}
      data-testid="lang-switcher"
      aria-label={t('common.language')}
      value={lang}
      onChange={e => setLang(e.target.value)}
    >
      {SUPPORTED_LANGUAGES.map(l => (
        <option key={l.code} value={l.code} lang={l.code} dir={l.dir}>
          {l.nativeName === l.englishName ? l.nativeName : `${l.nativeName} (${l.englishName})`}
        </option>
      ))}
    </select>
  );
}
