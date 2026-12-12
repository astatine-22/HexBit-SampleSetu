// i18n tests — registry (14 Indian languages incl. RTL Urdu), locale catalog
// validity/parity, placeholder matching, fallback chains, offline dict cache
// and Intl locale mapping. Pure JS: the React provider (src/lib/i18n.jsx) is a
// thin wrapper over this core.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  SUPPORTED_LANGUAGES, LANGS, LANG_CODES, DEFAULT_LANG, LANG_STORAGE_KEY,
  LOCALE_CACHE_PREFIX, localeFor, dirFor, fallbackChainFor, isLangCode, languageFor,
  storedLang, lookup, interpolate, createTranslator, flatKeys,
  encodeLocaleCache, decodeLocaleCache,
} from '../src/lib/i18n.js';

const LOCALES_DIR = new URL('../src/locales/', import.meta.url);
const load = lang => JSON.parse(readFileSync(new URL(`${lang}.json`, LOCALES_DIR), 'utf8'));
const shipped = () => readdirSync(LOCALES_DIR).filter(f => f.endsWith('.json')).map(f => f.replace('.json', ''));
const en = load('en');
const hi = load('hi');
const mr = load('mr');
const DICTS = { en, hi, mr };

/* ---------------- language registry ---------------- */

test('SUPPORTED_LANGUAGES declares the 14 Indian languages with full metadata', () => {
  assert.equal(SUPPORTED_LANGUAGES.length, 14);
  assert.deepEqual(LANG_CODES, SUPPORTED_LANGUAGES.map(l => l.code));
  assert.equal(new Set(LANG_CODES).size, 14, 'codes are unique');
  for (const l of SUPPORTED_LANGUAGES) {
    assert.ok(l.code && l.nativeName && l.englishName && l.bcp47Locale, `${l.code} metadata complete`);
    assert.ok(l.dir === 'ltr' || l.dir === 'rtl', `${l.code} dir is ltr or rtl`);
  }
  // spot-check native scripts named in the spec
  const by = code => SUPPORTED_LANGUAGES.find(l => l.code === code);
  assert.equal(by('hi').nativeName, 'हिन्दी');
  assert.equal(by('mr').nativeName, 'मराठी');
  assert.equal(by('hne').nativeName, 'छत्तीसगढ़ी');
  assert.equal(by('bn').nativeName, 'বাংলা');
  assert.equal(by('ta').nativeName, 'தமிழ்');
  assert.equal(by('gu').nativeName, 'ગુજરાતી');
  assert.equal(by('ur').nativeName, 'اردو');
  // back-compat LANGS view keeps native labels
  assert.equal(LANGS.find(l => l.code === 'hi').label, 'हिन्दी');
});

test('RTL: only Urdu is rtl, every other language is ltr', () => {
  assert.equal(dirFor('ur'), 'rtl');
  for (const l of SUPPORTED_LANGUAGES.filter(l => l.code !== 'ur')) {
    assert.equal(dirFor(l.code), 'ltr', `${l.code} must be ltr`);
  }
  assert.equal(languageFor('ur').dir, 'rtl');
});

test('localeFor maps each language to its BCP-47 locale for Intl', () => {
  assert.equal(localeFor('hi'), 'hi-IN');
  assert.equal(localeFor('mr'), 'mr-IN');
  assert.equal(localeFor('hne'), 'hne-IN');
  assert.equal(localeFor('ta'), 'ta-IN');
  assert.equal(localeFor('ur'), 'ur-IN');
  assert.equal(localeFor('en'), 'en');
  assert.equal(localeFor('xx'), undefined);
  // usable directly with Intl.DateTimeFormat
  const d = new Date('2026-12-12T10:30:00Z');
  for (const l of SUPPORTED_LANGUAGES) {
    const fmt = new Intl.DateTimeFormat(l.bcp47Locale, { day: '2-digit', month: 'short' });
    assert.ok(fmt.format(d).length > 0, `${l.code} locale formats dates`);
  }
});

test('fallback chain: hne falls back to hi then en; everything else to en', () => {
  assert.deepEqual(fallbackChainFor('hne'), ['hi', DEFAULT_LANG]);
  assert.deepEqual(fallbackChainFor('hi'), [DEFAULT_LANG]);
  assert.deepEqual(fallbackChainFor('ta'), [DEFAULT_LANG]);
  assert.deepEqual(fallbackChainFor('ur'), [DEFAULT_LANG]);
  assert.deepEqual(fallbackChainFor('xx'), [DEFAULT_LANG], 'unknown language still ends at en');
});

/* ---------------- locale catalogs ---------------- */

test('every locale file in src/locales is valid JSON with non-empty string leaves', () => {
  for (const lang of shipped()) {
    const dict = load(lang);
    for (const key of flatKeys(dict)) {
      const v = lookup(dict, key);
      assert.equal(typeof v, 'string', `${lang}:${key} must be a string leaf`);
      assert.ok(v.trim().length > 0, `${lang}:${key} must not be empty`);
    }
  }
});

test('hi.json and mr.json cover the full en.json key tree (711 keys)', () => {
  const E = flatKeys(en).sort().join('\n');
  assert.ok(E.split('\n').length >= 700, 'substantial source-of-truth catalog');
  assert.equal(flatKeys(hi).sort().join('\n'), E, 'hi covers every en key');
  assert.equal(flatKeys(mr).sort().join('\n'), E, 'mr covers every en key');
});

test('every locale only uses keys that exist in en, with identical {{placeholders}}', () => {
  const E = new Set(flatKeys(en));
  const varsOf = s => [...String(s).matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map(m => m[1]).sort().join(',');
  const dig = (d, k) => k.split('.').reduce((n, p) => (n && typeof n === 'object') ? n[p] : undefined, d);
  for (const lang of shipped()) {
    if (lang === 'en') continue;
    const dict = load(lang);
    for (const key of flatKeys(dict)) {
      assert.ok(E.has(key), `${lang}:${key} must exist in en.json (no stray keys)`);
      assert.equal(varsOf(dig(dict, key)), varsOf(dig(en, key)), `${lang}:${key} placeholders must match en`);
    }
  }
});

test('critical medical, cold-chain, rejection and DPDP keys are translated in every shipped locale', () => {
  const CRITICAL = [
    'landing.tests.doNotRefrigerate', 'landing.tests.coldBox', 'landing.tests.controlled',
    'dash.collect.preSeal2Ambient', 'dash.collect.preSeal2Frozen', 'dash.collect.preSeal2Cold',
    'dash.detail.qcBody', 'dash.detail.qcTerminalNote', 'dash.detail.rejectedAtQc', 'dash.detail.terminalNote',
    'dash.intake.consentAdult', 'dash.intake.consentMinor', 'dash.intake.dpdpIntro', 'dash.intake.dpdpConsentNotice',
    'landing.footer.dpdp', 'chat.greeting',
  ];
  for (const lang of shipped()) {
    const dict = load(lang);
    for (const key of CRITICAL) {
      const v = lookup(dict, key);
      assert.ok(v && v.trim().length >= 8, `${lang}:${key} must carry a real translation, got "${v}"`);
      if (lang !== 'en') {
        assert.notEqual(v, lookup(en, key), `${lang}:${key} must not be an untranslated English leftover`);
      }
    }
    // short-by-nature labels must still exist and be non-empty
    for (const key of ['common.language', 'common.close', 'common.copy', 'dash.temp.coldBox']) {
      const v = lookup(dict, key);
      assert.ok(v && v.trim().length >= 2, `${lang}:${key} must be present and non-empty`);
    }
  }
});

test('domain identifiers stay untranslated inside every locale', () => {
  for (const lang of shipped()) {
    const dict = load(lang);
    assert.ok(lookup(dict, 'auth.register.asPhcSub').includes('PHC_STAFF'), `${lang} keeps PHC_STAFF`);
    assert.ok(lookup(dict, 'auth.register.asLabSub').includes('LAB_TECH'), `${lang} keeps LAB_TECH`);
    assert.ok(lookup(dict, 'roles.DISTRICT_ADMIN'), `${lang} keeps enum keys as JSON keys`);
    assert.ok(lookup(dict, 'status.WITH_COURIER'), `${lang} keeps status enum keys`);
    // technical tokens survive inside translated sentences
    assert.ok(lookup(dict, 'landing.track.statusLine').length > 0);
  }
  // en values keep the exact tokens
  assert.ok(lookup(en, 'auth.invite.codeLabel').startsWith('8-'));
});

/* ---------------- translation mechanics ---------------- */

test('interpolation replaces {{var}} placeholders and leaves unknown ones intact', () => {
  assert.equal(interpolate('Status: {{status}}.', { status: 'COLLECTED' }), 'Status: COLLECTED.');
  assert.equal(interpolate('{{a}} + {{a}} = {{ b }}', { a: '2' }), '2 + 2 = {{ b }}'); // unknown padded var untouched
  assert.equal(interpolate('{{x}} {{y}}', { x: '1' }), '1 {{y}}');
  assert.equal(interpolate('no placeholders', {}), 'no placeholders');
  assert.equal(interpolate(null, { a: 1 }), null, 'null-safe');
});

test('catalog strings interpolate end-to-end in every shipped language', () => {
  for (const lang of shipped()) {
    const t = createTranslator({ en, [lang]: load(lang) }, lang, { fallbackChain: fallbackChainFor(lang) });
    const out = t('landing.track.authorisedFor', { id: 'BC-00408' });
    assert.ok(out.includes('BC-00408'), `${lang} interpolates ids`);
  }
});

test('fallback order: active lang → chain (hi for hne) → explicit fallback → key itself', () => {
  const partial = {
    en: { a: { only: 'EN value', shared: 'en shared' }, hne: { a: { hiOnly: 'HI value' }, shared: 'hi shared' } },
    hi: { a: { hiOnly: 'हिन्दी value' }, shared: 'हिन्दी shared' },
    hne: { a: { hneOnly: 'छत्तीसगढ़ी value' }, shared: 'छत्तीसगढ़ी shared' },
  };
  // hne → hi → en chain
  const tHne = createTranslator(partial, 'hne', { fallbackChain: ['hi', 'en'] });
  assert.equal(tHne('a.hneOnly'), 'छत्तीसगढ़ी value');   // active hit
  assert.equal(tHne('a.hiOnly'), 'हिन्दी value');           // missing in hne → hi
  assert.equal(tHne('a.only'), 'EN value');                 // missing everywhere but en
  assert.equal(tHne('a.missing', null, 'fb'), 'fb');        // explicit fallback
  assert.equal(tHne('a.missing'), 'a.missing');             // nothing → the key itself
  // plain en-only chain
  const tTa = createTranslator(partial, 'ta', { fallbackChain: fallbackChainFor('ta') });
  assert.equal(tTa('a.hiOnly'), 'a.hiOnly', 'en chain never leaks hi-only keys');
  assert.equal(tTa('a.only'), 'EN value');
  // default options object keeps en as the terminal fallback
  const mini = { a: { only: 'EN value' } };
  const tDefault = createTranslator({ en: mini }, 'hi', { fallbackChain: ['fr'] });
  assert.equal(tDefault('a.only'), 'EN value', 'chain is always terminated with en');
});

test('nested dotted lookup is exact and safe on bad paths', () => {
  assert.equal(lookup({ a: { b: { c: 'leaf' } } }, 'a.b.c'), 'leaf');
  assert.equal(lookup({ a: { b: {} } }, 'a.b.c'), undefined);
  assert.equal(lookup({ a: { b: 'str' } }, 'a.b.c'), undefined, 'does not descend into strings');
  assert.equal(lookup(null, 'a'), undefined);
  assert.equal(lookup(en, 'dash'), undefined, 'object nodes are not returned as values');
});

/* ---------------- persistence & offline cache ---------------- */

test('language persistence: default en, accepts all 14 codes, rejects garbage', () => {
  const make = store => ({
    getItem: k => store[k],
    setItem: (k, v) => { store[k] = v; },
    removeItem: k => { delete store[k]; },
  });
  assert.equal(storedLang(make({})), DEFAULT_LANG, 'no stored value → en');
  for (const l of SUPPORTED_LANGUAGES) {
    assert.equal(storedLang(make({ [LANG_STORAGE_KEY]: l.code })), l.code, `${l.code} persists`);
    assert.equal(isLangCode(l.code), true);
  }
  assert.equal(storedLang(make({ [LANG_STORAGE_KEY]: 'fr' })), DEFAULT_LANG, 'unsupported code → en');
  assert.equal(storedLang(make({ [LANG_STORAGE_KEY]: 'EN' })), DEFAULT_LANG, 'case-sensitive → en');
  assert.equal(storedLang(null), DEFAULT_LANG, 'no storage access at all → en');
  assert.equal(storedLang({ getItem: () => { throw new Error('private mode'); } }), DEFAULT_LANG, 'storage failure → en');
});

test('offline locale cache: encode/decode round-trip, rejects corrupt payloads', () => {
  const dict = { a: { b: 'ਟੈਕਸਟ {{x}}' }, c: 'ੴ' };
  const raw = encodeLocaleCache(dict);
  assert.deepEqual(decodeLocaleCache(raw), dict, 'round-trips unicode intact');
  assert.equal(decodeLocaleCache('not json{'), null, 'corrupt JSON → null');
  assert.equal(decodeLocaleCache('[1,2,3]'), null, 'arrays are not dictionaries');
  assert.equal(decodeLocaleCache('42'), null, 'scalars are not dictionaries');
  assert.equal(decodeLocaleCache(null), null, 'null-safe');
  assert.equal(decodeLocaleCache(''), null, 'empty-safe');
  // cache keys are namespaced per language so several locales can coexist
  assert.ok(LOCALE_CACHE_PREFIX.endsWith('_locale.'));
});

test('flatKeys reports dotted leaf paths including deep nesting', () => {
  assert.deepEqual(flatKeys({ a: { b: 1, c: { d: 'x' } }, e: 'y' }).sort(), ['a.b', 'a.c.d', 'e']);
  assert.deepEqual(flatKeys(null), []);
});
