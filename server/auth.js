// Auth primitives — node:crypto only (scrypt + HMAC-SHA256 JWT + timing-safe compares).
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { hotpCode, totpCounter } from '../src/lib/domain.js';
import { hexToBytes } from '../src/lib/sha256.js';

export const JWT_SECRET = process.env.JWT_SECRET || 'sample_setu-dev-jwt-secret-change-in-production';
export const JWT_TTL_SEC = 8 * 3600;
export const INVITE_TTL_HOURS = 48;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Shared cross-device route-verification key (64 hex). Derived deterministically
 *  from the server secret; never exposes a device's private signing secret. */
export function routeVerificationKeyHex(env = process.env) {
  const secret = env.ROUTE_KEY_SECRET || env.JWT_SECRET || JWT_SECRET;
  return createHmac('sha256', secret).update('sample_setu.route-verification.v1').digest('hex');
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
}

/** Canonical Indian phone form (+91XXXXXXXXXX) for mobiles and STD landlines.
 *  Accepts 9876543210, 09876543210, +91 98765 43210, 079-23241234,
 *  0771-2234567, 91 79 23241234 … and rejects short/junk digit strings. */
export function normalizePhone(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (!digits) return '';
  // International access prefix: 0091… → 91…
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Already country-coded: 91 + 9–10 national digits.
  if (digits.startsWith('91') && (digits.length === 11 || digits.length === 12)) {
    return `+${digits}`;
  }
  // Trunk 0 for mobile or STD landline: 0 + 9–10 national digits.
  if (digits.startsWith('0') && (digits.length === 10 || digits.length === 11)) {
    return `+91${digits.slice(1)}`;
  }
  // Plain 10-digit mobile number.
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  return '';
}

/** Invite codes are 8 characters from an unambiguous alphabet; stored only as SHA-256. */
export function normalizeInviteCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
export function hashInviteCode(code) {
  return createHash('sha256').update(normalizeInviteCode(code)).digest('hex');
}
export function generateInviteCode() {
  return Array.from(randomBytes(8), b => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join('');
}

/** Staff-login TOTP check (±1 time-step), separate from the per-event replay guard. */
export function verifyTotpSecret(secretHex, code, now = Date.now()) {
  if (!secretHex || !code) return false;
  let secret;
  try { secret = hexToBytes(secretHex); } catch { return false; }
  const c = totpCounter(now);
  const candidate = String(code).trim();
  for (const d of [-1, 0, 1]) if (hotpCode(secret, c + d) === candidate) return true;
  return false;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

export function verifyPassword(password, stored) {
  try {
    const [saltHex, hashHex] = String(stored || '').split(':');
    if (!saltHex || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}

export function signJwt(user, nowSec = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    user_id: user.user_id, role: user.role, facility_id: user.facility_id,
    district_id: user.district_id, iat: nowSec, exp: nowSec + JWT_TTL_SEC,
  }));
  const sig = b64url(createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

export function verifyJwt(token, nowSec = Math.floor(Date.now() / 1000)) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const expect = b64url(createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest());
    const a = Buffer.from(s), b = Buffer.from(expect);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(fromB64url(p).toString('utf8'));
    if (!payload.exp || payload.exp < nowSec) return null;
    return payload;
  } catch { return null; }
}

/** Provision (or return the existing) ACTIVE device key for a user+device.
 *  One secret per device_id forever (until revoked) — re-login on the same
 *  device returns the same secret; a new device_id gets a fresh 32-byte secret. */
export async function provisionDevice(pool, { user_id, facility_id, device_id }) {
  const id = device_id || `dev-${user_id}-${randomBytes(4).toString('hex')}`;
  const existing = (await pool.query('SELECT * FROM device_keys WHERE device_id=$1', [id])).rows[0];
  if (existing) {
    if (existing.user_id && existing.user_id !== user_id) return { error: 'device belongs to another user', status: 409 };
    if (existing.status === 'REVOKED') return { error: 'device revoked', status: 403 };
    return { device_id: existing.device_id, secret_hex: existing.secret_hex, status: existing.status };
  }
  const secret_hex = randomBytes(32).toString('hex');
  await pool.query(
    'INSERT INTO device_keys (device_id, user_id, facility_id, secret_hex) VALUES ($1,$2,$3,$4)',
    [id, user_id, facility_id, secret_hex]);
  return { device_id: id, secret_hex, status: 'ACTIVE' };
}

export function hmacHex(secretHex, message) {
  return createHmac('sha256', Buffer.from(secretHex, 'hex')).update(message).digest('hex');
}
export function safeEqualHex(a, b) {
  try {
    const x = Buffer.from(String(a || ''), 'hex'), y = Buffer.from(String(b || ''), 'hex');
    return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
  } catch { return false; }
}
