// Real scannable encodings — 100% offline, bundled at build time.
// 1D: Code 128 subset-B encoder (specimen IDs are ASCII). Pattern table is the
// standard Code-128 bar/space table (as in JsBarcode, MIT — node_modules/jsbarcode
// src/barcodes/CODE128/constants.js). Any standard scanner/phone app decodes it.
// QR: qrcode-generator (Kazuhiko Arase, MIT) — real QR matrix, error-correction M.
import qrcode from 'qrcode-generator';
import { hmacSha256Bytes, asciiBytes, hexToBytes } from './sha256.js';
import { ROUTE_KEY_DEMO, totpCounter } from './domain.js';

// Patient-ID helpers live with the ledger domain; re-exported here so codecs
// and UI helpers can import the Crockford toolkit from one place.
export {
  CROCKFORD_ALPHABET, phcCodePrefix, crockfordCheckChar,
  generateCrockfordPid, validatePidCheck,
} from './domain.js';

export const CODE128_B_PATTERNS = [
  '11011001100','11001101100','11001100110','10010011000','10010001100',
  '10001001100','10011001000','10011000100','10001100100','11001001000',
  '11001000100','11000100100','10110011100','10011011100','10011001110',
  '10111001100','10011101100','10011100110','11001110010','11001011100',
  '11001001110','11011100100','11001110100','11101101110','11101001100',
  '11100101100','11100100110','11101100100','11100110100','11100110010',
  '11011011000','11011000110','11000110110','10100011000','10001011000',
  '10001000110','10110001000','10001101000','10001100010','11010001000',
  '11000101000','11000100010','10110111000','10110001110','10001101110',
  '10111011000','10111000110','10001110110','11101110110','11010001110',
  '11000101110','11011101000','11011100010','11011101110','11101011000',
  '11101000110','11100010110','11101101000','11101100010','11100011010',
  '11101111010','11001000010','11110001010','10100110000','10100001100',
  '10010110000','10010000110','10000101100','10000100110','10110010000',
  '10110000100','10011010000','10011000010','10000110100','10000110010',
  '11000010010','11001010000','11110111010','11000010100','10001111010',
  '10100111100','10010111100','10010011110','10111100100','10011110100',
  '10011110010','11110100100','11110010100','11110010010','11011011110',
  '11011110110','11110110110','10101111000','10100011110','10001011110',
  '10111101000','10111100010','11110101000','11110100010','10111011110',
  '10111101110','11101011110','11110101110','11010000100','11010010000',
  '11010011100','1100011101011',
];
export const CODE128_START_B = 104, CODE128_STOP = 106;

/** Encode text as Code128-B. Returns symbol values, checksum, bit string and
 *  black-bar rectangles [{x,w}] in module units (add quiet zone when rendering). */
export function code128bEncode(text) {
  const s = String(text || '');
  if (!s || [...s].some(ch => { const c = ch.charCodeAt(0); return c < 32 || c > 126; }))
    throw new Error(`Code128-B needs printable ASCII (32–126): ${JSON.stringify(s)}`);
  const values = [...s].map(ch => ch.charCodeAt(0) - 32); // subset-B mapping
  const checksum = (CODE128_START_B + values.reduce((acc, v, i) => acc + v * (i + 1), 0)) % 103;
  const symbols = [CODE128_START_B, ...values, checksum, CODE128_STOP];
  const bits = symbols.map(v => CODE128_B_PATTERNS[v]).join('');
  const rects = [];
  let run = 0;
  for (let i = 0; i <= bits.length; i++) {
    if (bits[i] === '1') run++;
    else if (run) { rects.push({ x: i - run, w: run }); run = 0; }
  }
  return { text: s, values, symbols, checksum, start: CODE128_START_B, stop: CODE128_STOP, bits, rects, width: bits.length };
}

/* ----- Dynamic QR handoff payload (compact, signed) -----
   v1|id|stage|totp-counter|prev-hash-prefix|patient-code, HMAC-SHA256 signature
   (truncated hex) over the canonical string with the provisioned route key.
   The receiver scans it offline, verifies the signature locally, then checks
   the live TOTP separately — the QR proves WHICH handoff challenge this is. */
function qrCanonical({ id, stage, counter, prevHash, patCode }) {
  return ['TS1', id, `S${stage}`, `C${counter}`, String(prevHash || '').slice(0, 16), patCode].join('|');
}
const keyBytesOf = (signKey) => {
  if (!signKey) return asciiBytes(ROUTE_KEY_DEMO);
  return /^[0-9a-fA-F]{32,}$/.test(signKey) && signKey.length % 2 === 0 ? hexToBytes(signKey) : asciiBytes(signKey);
};
function qrSign(canonical, signKey) {
  return Array.from(hmacSha256Bytes(keyBytesOf(signKey), asciiBytes(canonical)))
    .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
/** Device signature over a custody event (server recomputes with the
 *  provisioned device secret). Canonical order == domain.hashEvent's. */
export function signEventCanonical(ev, secretHex) {
  const canonical = [ev.specimenId ?? ev.specimen_id, ev.type ?? ev.event_type, ev.actor ?? ev.actor_id,
    ev.role, ev.ts ?? ev.device_ts, ev.payload, ev.prevHash ?? ev.prev_hash].join('|');
  return Array.from(hmacSha256Bytes(hexToBytes(secretHex), asciiBytes(canonical)))
    .map(b => b.toString(16).padStart(2, '0')).join('');
}
export function qrPayloadFor({ id, patCode, stage = 1, counter = totpCounter(), prevHash = '', signKey = null }) {
  const base = { v: 1, id, st: stage, ctr: counter, prev: String(prevHash || '').slice(0, 16), pat: patCode };
  base.sig = qrSign(qrCanonical({ id, stage, counter, prevHash, patCode }), signKey);
  return JSON.stringify(base);
}
export function verifyQrPayload(payload, signKey = null) {
  try {
    const o = JSON.parse(payload);
    if (o.v !== 1 || !o.id || !o.sig) return { ok: false, reason: 'missing/invalid fields' };
    const canonical = qrCanonical({ id: o.id, stage: o.st, counter: o.ctr, prevHash: o.prev, patCode: o.pat });
    const matches = key => qrSign(canonical, key) === o.sig;
    return (matches(signKey) || (signKey && matches(null)))
      ? { ok: true, payload: o }
      : { ok: false, reason: 'signature mismatch — payload was not issued by a sample_setu device' };
  } catch { return { ok: false, reason: 'not a sample_setu QR payload' }; }
}

/** Full local assessment of a scanned/pasted QR payload for a handoff:
 *  signature → stage binding (replay of a past stage fails) → TOTP-counter
 *  freshness (±1 window, same drift tolerance as the TOTP itself).
 *  Returns {ok, verdict, reason, payload?}. */
export function assessQrPayload(text, { specimenId = null, stage = null, nowMs = Date.now(), signKey = null } = {}) {
  const v = verifyQrPayload(text, signKey);
  if (!v.ok) return { ok: false, verdict: 'bad-signature', reason: v.reason };
  const p = v.payload;
  if (stage !== null && p.st !== stage)
    return { ok: false, verdict: 'wrong-stage', reason: `QR is for handoff stage ${p.st}, but this acceptance is stage ${stage} — replayed/stale QR refused. Ask the sender to show the current stage QR.`, payload: p };
  if (Math.abs(p.ctr - totpCounter(nowMs)) > 1)
    return { ok: false, verdict: 'expired-challenge', reason: `QR challenge counter is ${Math.abs(p.ctr - totpCounter(nowMs))} window(s) old — expired. Ask the sender to display a fresh QR.`, payload: p };
  if (specimenId && p.id !== specimenId)
    return { ok: false, verdict: 'wrong-specimen', reason: `QR is for specimen ${p.id}, not ${specimenId}.`, payload: p };
  return { ok: true, verdict: 'ok', reason: `QR verified: ${p.id} · stage ${p.st} · signature valid · counter fresh`, payload: p };
}

/* ----- v:2 dispatch / batch packet QR (no TOTP-expiry; transit window) -----
   TS2|pkg|ids,...|Sstage|dispatcher|from|to|dispatch-ts|temp-band|prev-hash
   Signed with the same shared route key, so sender and receiver devices can
   verify offline. The packet intentionally carries zero patient identity and
   zero test/diagnosis names — only barcodes, facilities and packet metadata. */
function dispatchCanonical(p) {
  return ['TS2', p.pkg, (p.ids || []).join(','), `S${p.st}`, p.dsp, p.from, p.to, p.dt, p.tmp, String(p.prev || '').slice(0, 16)].join('|');
}
/** QR byte-mode is not UTF-8 safe in the bundled encoder. Normalise every
 *  signed packet field to printable ASCII so scanning never yields mangled JSON. */
const qrAscii = value => String(value ?? '')
  .replace(/[\u2013\u2014\u2212]/g, '-')   // en/em dash, minus
  .replace(/\u00b0/g, '')                  // degree sign (2–8°C → 2-8C)
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/[\u201c\u201d]/g, '"')
  .replace(/\u00a0/g, ' ')
  .replace(/[^\x20-\x7e]/g, '?');
export function dispatchQrPayloadFor({
  pkgId, ids = [], stage = 1, dispatcher, fromFacility, toLab,
  expectedCourier = null, dispatchTs = new Date().toISOString(), tempBand = '2-8C',
  prevHash = '', signKey = null,
}) {
  const cleanIds = (Array.isArray(ids) ? ids : [ids]).map(id => qrAscii(id).trim().toUpperCase()).filter(Boolean);
  const base = {
    v: 2,
    pkg: qrAscii(pkgId || cleanIds[0] || ''),
    ids: cleanIds,
    st: stage,
    dsp: qrAscii(dispatcher).trim(),
    from: qrAscii(fromFacility).trim(),
    to: qrAscii(toLab).trim(),
    cur: expectedCourier ? qrAscii(expectedCourier).trim() : null,
    dt: qrAscii(dispatchTs),
    tmp: qrAscii(tempBand || '2-8C'),
    prev: qrAscii(prevHash).slice(0, 16),
  };
  base.sig = qrSign(dispatchCanonical(base), signKey);
  return JSON.stringify(base);
}
export function verifyDispatchQr(text, signKey = null) {
  let o;
  try { o = JSON.parse(text); } catch { return { ok: false, reason: 'not a sample_setu QR payload' }; }
  if (o?.v === 1) {
    const legacy = verifyQrPayload(text, signKey);
    return legacy.ok ? { ok: true, version: 1, legacy: true, payload: legacy.payload } : legacy;
  }
  if (o?.v !== 2) return { ok: false, reason: 'missing/invalid dispatch packet version' };
  if (!Array.isArray(o.ids) || !o.ids.length) return { ok: false, reason: 'dispatch packet has no specimen ids' };
  if (!o.dt || !o.from || !o.to || !o.sig) return { ok: false, reason: 'missing/invalid dispatch packet fields' };
  const canonical = dispatchCanonical({ ...o, ids: o.ids.map(id => String(id).toUpperCase()) });
  // Dispatch packets use the shared route key so sender and receiver devices
  // verify each other offline; accept an explicit key first, then fall back.
  const matches = key => qrSign(canonical, key) === o.sig;
  return matches(signKey) || (signKey && matches(null))
    ? { ok: true, version: 2, payload: o }
    : { ok: false, reason: 'signature mismatch — dispatch packet was not issued by a sample_setu device' };
}
const isLabRole = role => /^(labtech|pathologist|LAB_TECH|PATHOLOGIST)$/i.test(String(role || ''));
const sameFacility = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
export function assessDispatchScan(text, {
  myFacility = null, myRole = null, expectedStage = null,
  scannedTubeId = null, nowMs = Date.now(), signKey = null,
} = {}) {
  const v = verifyDispatchQr(text, signKey);
  if (!v.ok) return { ok: false, verdict: 'bad-signature', reason: v.reason };
  if (v.legacy) {
    // Legacy v:1 handoff QR: preserve the original TOTP-freshness semantics.
    const legacy = assessQrPayload(text, { specimenId: scannedTubeId || null, stage: expectedStage, nowMs, signKey });
    return legacy.ok ? { ...legacy, version: 1 } : { ...legacy, version: 1 };
  }
  const p = v.payload;
  if (expectedStage !== null && Number(expectedStage) !== Number(p.st))
    return { ok: false, verdict: 'wrong-stage', reason: `Packet is for dispatch stage ${p.st}, but this acceptance is stage ${expectedStage}.`, payload: p };
  if (isLabRole(myRole) && myFacility && !sameFacility(p.to, myFacility))
    return { ok: false, verdict: 'wrong-destination', reason: `Wrong destination: packet is addressed to ${p.to}, not ${myFacility}.`, payload: p };
  if (scannedTubeId) {
    const tube = String(scannedTubeId).trim().toUpperCase();
    if (!p.ids.map(id => String(id).toUpperCase()).includes(tube))
      return { ok: false, verdict: 'wrong-tube', reason: `Tube ${scannedTubeId} is not listed in packet ${p.pkg}.`, payload: p };
  }
  const dispatchMs = Date.parse(p.dt);
  const elapsedHours = Number.isFinite(dispatchMs) ? Math.max(0, (nowMs - dispatchMs) / 3.6e6) : 0;
  const receivedAt = new Date(nowMs).toISOString();
  const tubeNote = scannedTubeId ? ` · tube ${String(scannedTubeId).toUpperCase()} confirmed` : '';
  return {
    ok: true, verdict: 'ok', version: 2, receivedAt, elapsedHours, payload: p,
    reason: `Packet ${p.pkg} verified · ${p.ids.length} tube(s) · ${p.from} → ${p.to} · transit ${elapsedHours.toFixed(1)}h${tubeNote}`,
  };
}

/** Real QR module matrix for a payload string. EC level M, auto version. */
export function qrMatrix(payload) {
  const qr = qrcode(0, 'M');
  qr.addData(String(payload));
  qr.make();
  const count = qr.getModuleCount();
  return { count, isDark: (r, c) => qr.isDark(r, c) };
}

/** Next handoff stage a specimen will go through (for dynamic payloads). */
export function nextHandoffStage(spec) {
  if (!spec) return 1;
  if (spec.handoffStage) return spec.handoffStage;
  return spec.status === 'WITH_COURIER' ? 2 : 1;
}
