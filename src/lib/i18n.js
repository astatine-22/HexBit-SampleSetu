// i18n core — pure JS (no React) so unit tests run under `node --test`.
// Resolution order: active locale → per-language fallback chain → en → key.
// Chhattisgarhi (hne) falls back to Hindi (same script, closest relative);
// every other language falls back to English, the source-of-truth catalog.
export const SUPPORTED_LANGUAGES = [
  { code: 'en', nativeName: 'English', englishName: 'English', bcp47Locale: 'en', dir: 'ltr' },
  { code: 'hi', nativeName: 'हिन्दी', englishName: 'Hindi', bcp47Locale: 'hi-IN', dir: 'ltr' },
  { code: 'mr', nativeName: 'मराठी', englishName: 'Marathi', bcp47Locale: 'mr-IN', dir: 'ltr' },
  { code: 'hne', nativeName: 'छत्तीसगढ़ी', englishName: 'Chhattisgarhi', bcp47Locale: 'hne-IN', dir: 'ltr', fallback: 'hi' },
  { code: 'bn', nativeName: 'বাংলা', englishName: 'Bengali', bcp47Locale: 'bn-IN', dir: 'ltr' },
  { code: 'te', nativeName: 'తెలుగు', englishName: 'Telugu', bcp47Locale: 'te-IN', dir: 'ltr' },
  { code: 'ta', nativeName: 'தமிழ்', englishName: 'Tamil', bcp47Locale: 'ta-IN', dir: 'ltr' },
  { code: 'gu', nativeName: 'ગુજરાતી', englishName: 'Gujarati', bcp47Locale: 'gu-IN', dir: 'ltr' },
  { code: 'kn', nativeName: 'ಕನ್ನಡ', englishName: 'Kannada', bcp47Locale: 'kn-IN', dir: 'ltr' },
  { code: 'ml', nativeName: 'മലയാളം', englishName: 'Malayalam', bcp47Locale: 'ml-IN', dir: 'ltr' },
  { code: 'or', nativeName: 'ଓଡ଼ିଆ', englishName: 'Odia', bcp47Locale: 'or-IN', dir: 'ltr' },
  { code: 'pa', nativeName: 'ਪੰਜਾਬੀ', englishName: 'Punjabi', bcp47Locale: 'pa-IN', dir: 'ltr' },
  { code: 'as', nativeName: 'অসমীয়া', englishName: 'Assamese', bcp47Locale: 'as-IN', dir: 'ltr' },
  { code: 'ur', nativeName: 'اردو', englishName: 'Urdu', bcp47Locale: 'ur-IN', dir: 'rtl' },
];

/** Back-compat view of the registry (code + native label). */
export const LANGS = SUPPORTED_LANGUAGES.map(l => ({ code: l.code, label: l.nativeName, native: l.nativeName }));
export const LANG_CODES = SUPPORTED_LANGUAGES.map(l => l.code);
export const DEFAULT_LANG = 'en';
export const LANG_STORAGE_KEY = 'sample_setu_lang';
/** Per-locale dictionary cache in localStorage (offline-first lazy loading). */
export const LOCALE_CACHE_PREFIX = 'sample_setu_locale.';

const LANG_MAP = new Map(SUPPORTED_LANGUAGES.map(l => [l.code, l]));

export function languageFor(lang) {
  return LANG_MAP.get(lang) || null;
}

/** BCP-47 locale for Intl date formatting (undefined → host default). */
export function localeFor(lang) {
  return LANG_MAP.get(lang)?.bcp47Locale ?? undefined;
}

/** Text direction for the language — 'rtl' only for Urdu. */
export function dirFor(lang) {
  return LANG_MAP.get(lang)?.dir || 'ltr';
}

/** Fallback chain, always ending at en (the source-of-truth catalog). */
export function fallbackChainFor(lang) {
  const fb = LANG_MAP.get(lang)?.fallback;
  return fb && fb !== DEFAULT_LANG ? [fb, DEFAULT_LANG] : [DEFAULT_LANG];
}

export function isLangCode(v) {
  return typeof v === 'string' && LANG_MAP.has(v);
}

/** Read the persisted language safely (SSR/private-mode-proof). Default 'en'. */
export function storedLang(storage) {
  try {
    const v = storage?.getItem?.(LANG_STORAGE_KEY);
    return isLangCode(v) ? v : DEFAULT_LANG;
  } catch { return DEFAULT_LANG; }
}

/* ---------------- locale dictionary cache (offline-first) ---------------- */

export function encodeLocaleCache(dict) {
  return JSON.stringify(dict);
}

/** Parse a cached locale dictionary; null when corrupt or not an object. */
export function decodeLocaleCache(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const d = JSON.parse(raw);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch { return null; }
}

/* ---------------- lookup, interpolation, translation ---------------- */

/** Dotted-path lookup in a nested dictionary. Returns undefined when absent. */
export function lookup(dict, key) {
  if (!dict || !key) return undefined;
  let node = dict;
  for (const part of String(key).split('.')) {
    if (node == null || typeof node !== 'object' || !(part in node)) return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/** Replace {{var}} placeholders with provided values. */
export function interpolate(text, vars) {
  if (!text || !vars) return text;
  return String(text).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, name) =>
    name in vars ? String(vars[name]) : m);
}

/** Build a translator over the given dictionaries ({ en, ... }).
 *  Resolution order: active lang → fallbackChain (always ends at en) →
 *  explicit fallback argument → the key itself. */
export function createTranslator(dicts, lang = DEFAULT_LANG, { fallbackChain = [DEFAULT_LANG] } = {}) {
  const active = dicts[lang] || {};
  const chain = fallbackChain.includes(DEFAULT_LANG) ? fallbackChain : [...fallbackChain, DEFAULT_LANG];
  return (key, vars = null, fallback = undefined) => {
    let hit = lookup(active, key);
    if (hit === undefined) {
      for (const fb of chain) {
        hit = lookup(dicts[fb], key);
        if (hit !== undefined) break;
      }
    }
    if (hit === undefined) hit = fallback;
    return hit === undefined ? key : interpolate(hit, vars);
  };
}

/** Flatten nested dictionary keys to dotted paths for parity checks.
 *  Returns a sorted array of leaf key paths. */
export function flatKeys(obj, prefix = '') {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? flatKeys(v, prefix ? `${prefix}.${k}` : k)
      : [prefix ? `${prefix}.${k}` : k]);
}
