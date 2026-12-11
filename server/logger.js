// Structured single-line JSON logger with recursive PII/token redaction.
// No dependencies. LOG_SILENT=1 silences output; an injectable sink keeps tests clean.

export const REDACT_KEYS = [
  'authorization', 'password', 'secret', 'secret_hex', 'totp_2fa_code', 'encrypted_pii',
  'token', 'phone', 'name', 'abha', 'abha_id', 'from_phone', 'patient_name', 'jwt',
];
const REDACTED = '[REDACTED]';
const keyIsSensitive = (k) => {
  const low = String(k).toLowerCase().replace(/[-_]/g, '');
  return REDACT_KEYS.some(r => low.includes(r.toLowerCase().replace(/[-_]/g, '')));
};

/** Recursively redact sensitive keys (case/underscore/hyphen insensitive). */
export function redact(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = keyIsSensitive(k) ? REDACTED : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

let sink = process.env.LOG_SILENT === '1' ? () => {} : (line) => process.stdout.write(line + '\n');
export function setLogSink(fn) { sink = fn || sink; }
export function resetLogSink() { sink = process.env.LOG_SILENT === '1' ? () => {} : (line) => process.stdout.write(line + '\n'); }

export function log(level, msg, fields = {}) {
  const record = { ts: new Date().toISOString(), level, msg, ...redact(fields) };
  const line = JSON.stringify(record);
  sink(line);
  return line;
}
export const logger = {
  info: (msg, f) => log('info', msg, f),
  warn: (msg, f) => log('warn', msg, f),
  error: (msg, f) => log('error', msg, f),
  debug: (msg, f) => log('debug', msg, f),
};

/** One line per HTTP request. */
export function logRequest({ req_id, method, path, status, duration_ms, extra = {} }) {
  return log(status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', 'http_request', {
    req_id, method, path, status, duration_ms, ...extra,
  });
}

export function newReqId() {
  return 'req-' + Math.random().toString(36).slice(2, 10);
}
