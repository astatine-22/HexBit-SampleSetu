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
    const expect = qrSign(qrCanonical({ id: o.id, stage: o.st, counter: o.ctr, prevHash: o.prev, patCode: o.pat }), signKey);
    return expect === o.sig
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
