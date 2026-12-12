// Help chatbot — grounded system prompt + upstream LLM call (OpenAI-compatible).
// The provider API key lives ONLY in process.env.CHATBOT_API_KEY (server side);
// it is never sent to the browser. Default endpoint is Groq (OpenAI-compatible).
import catalog from '../src/lib/referenceCatalog.json' with { type: 'json' };

export const CHAT_MESSAGE_MAX = 2000;   // single user message, characters
export const CHAT_HISTORY_MAX = 20;    // conversation turns sent by the client
export const CHAT_ITEM_MAX = 2000;     // per history item content, characters
/** UI languages the chatbot understands/replies in (must match src/lib/i18n.js). */
export const CHAT_LANGS = ['en', 'hi', 'mr', 'hne', 'bn', 'te', 'ta', 'gu', 'kn', 'ml', 'or', 'pa', 'as', 'ur'];
const CHAT_LANG_NAMES = {
  en: 'English',
  hi: 'Hindi (हिन्दी, Devanagari script)',
  mr: 'Marathi (मराठी, Devanagari script)',
  hne: 'Chhattisgarhi (छत्तीसगढ़ी, Devanagari script)',
  bn: 'Bengali (বাংলা, Bangla script)',
  te: 'Telugu (తెలుగు)',
  ta: 'Tamil (தமிழ்)',
  gu: 'Gujarati (ગુજરાતી)',
  kn: 'Kannada (ಕನ್ನಡ)',
  ml: 'Malayalam (മലയാളം)',
  or: 'Odia (ଓଡ଼ିଆ)',
  pa: 'Punjabi (ਪੰਜਾਬੀ, Gurmukhi script)',
  as: 'Assamese (অসমীয়া)',
  ur: 'Urdu (اردو, right-to-left Nastaliq script)',
};

/* ---------------- request validation ---------------- */

/** Validate a /api/chat body: { message, history?, lang? }.
 *  Returns { ok, message, history, lang } on success or { ok: false, error }. */
export function validateChatBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'request body must be a JSON object' };
  }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return { ok: false, error: 'message is required' };
  if (message.length > CHAT_MESSAGE_MAX) {
    return { ok: false, error: `message must be at most ${CHAT_MESSAGE_MAX} characters` };
  }
  let lang = body.lang === undefined || body.lang === null ? 'en' : String(body.lang).trim().toLowerCase();
  if (!CHAT_LANGS.includes(lang)) {
    return { ok: false, error: `lang must be one of ${CHAT_LANGS.join(', ')}` };
  }
  let history = [];
  if (body.history !== undefined && body.history !== null) {
    if (!Array.isArray(body.history)) return { ok: false, error: 'history must be an array' };
    if (body.history.length > CHAT_HISTORY_MAX) {
      return { ok: false, error: `history must contain at most ${CHAT_HISTORY_MAX} messages` };
    }
    for (const item of body.history) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, error: 'each history item must be an object with role and content' };
      }
      if (item.role !== 'user' && item.role !== 'assistant') {
        return { ok: false, error: 'history role must be "user" or "assistant"' };
      }
      const content = typeof item.content === 'string' ? item.content.trim() : '';
      if (!content) return { ok: false, error: 'history content must be a non-empty string' };
      if (content.length > CHAT_ITEM_MAX) {
        return { ok: false, error: `history messages must be at most ${CHAT_ITEM_MAX} characters` };
      }
      history.push({ role: item.role, content });
    }
  }
  return { ok: true, message, history, lang };
}

/* ---------------- grounded system prompt ---------------- */

/** Compact specimen notation: keep the base matrix + key additive only. */
function shortSpecimen(s) {
  const t = String(s || '').toLowerCase();
  if (!t) return '-';
  let base = (t.split('(')[0].trim() || t);
  base = base.replace(/whole blood/, 'wb').replace(/venous blood/, 'wb').replace(/\s+or\s+.*$/, '');
  const additive = /(edta|naf|kox|citrate|heparin|fluoride)/.exec(t)?.[1];
  return base + (additive ? `/${additive}` : '');
}

/** Compact per-test transport annotations: only deviations from the stated
 *  default (2-8C monitored cold box) are spelled out, to keep the prompt small. */
function shortTransport(t) {
  const notes = [];
  const lo = t.temp_min_c, hi = t.temp_max_c;
  const isDefaultRange = lo === 2 && hi === 8;
  if (!isDefaultRange) notes.push(lo == null || hi == null ? 'see portal' : `${lo}-${hi}C`);
  if (t.allow_room_temp) notes.push(`room<=${t.max_hours_room_temp ?? '?'}h`);
  if (t.max_hours_cold_box != null && t.max_hours_cold_box !== 168) notes.push(`cold<=${t.max_hours_cold_box}h`);
  if (t.do_not_refrigerate) notes.push('no-fridge-unspun');
  if (t.light_sensitive) notes.push('light-sensitive');
  if (t.dry_ice) notes.push('dry-ice');
  return notes.join('/');
}

let cachedPrompt = null;

/** System prompt strictly grounded in sample_setu's features and reference catalog.
 *  Deliberately compact: the provider tier has a tight TPM budget, so tests are
 *  grouped per discipline and annotated in shorthand (matrix + exceptions only). */
export function buildSystemPrompt() {
  if (cachedPrompt) return cachedPrompt;
  const byDisc = new Map();
  for (const t of (catalog.tests || [])) {
    if (!byDisc.has(t.discipline)) byDisc.set(t.discipline, []);
    byDisc.get(t.discipline).push(t);
  }
  const testBlocks = [...byDisc.entries()].map(([disc, ts]) =>
    `${disc} (${ts.length}): ${ts.map(t => {
      const tr = shortTransport(t);
      return `${t.test_name} [${shortSpecimen(t.specimen_type)}${tr ? `; ${tr}` : ''}]`;
    }).join(', ')}`);
  const facilities = (catalog.facilities || [])
    .map(f => `${f.facility_name} (${f.facility_type}, ${f.block_district}) — ${f.registration_status}`)
    .join('; ');
  cachedPrompt = [
    'You are the sample_setu help assistant. sample_setu is a public-health diagnostic sample custody and lab reporting portal for Primary Health Centres (PHCs), couriers and diagnostic laboratories in Chhattisgarh, India. Answer questions about using the portal clearly and concisely. If a question is outside the portal\'s scope, say so briefly and steer back to portal features.',
    '',
    'PUBLIC SAMPLE TRACKING ("Track Your Sample" form):',
    '- Anyone can check a sample without signing in by entering the Specimen Barcode printed on the tube (format BC-xxxxx, e.g. BC-00408) plus the Patient Token (format PAT-xxxx, e.g. PAT-2214). No password is needed.',
    '- The patient token is a pseudonymised code: it deliberately contains no name, phone or other identifying detail.',
    '- An authorised report is only released after a pathologist authorises it. Rejected or quarantined samples never produce a report; a recollection tube is required.',
    '',
    'FACILITY REGISTRATION & STAFF SIGN-IN:',
    '- New facilities register via "Register Facility": choose PHC or Lab, provide facility name, district/block, head of facility name, phone and a password (min 8 chars). Registration may be pending District Admin approval unless auto-approve is enabled.',
    '- Staff sign in with identifier (email or phone) + password. Single-use staff invites (created by District Admin / Supervisor MO, expire in 48 h) are activated with the invite code, a new password and a device id. Pathologists must complete an additional TOTP two-factor step.',
    '- Roles: PHC_STAFF, COURIER, LAB_TECH, PATHOLOGIST, SUPERVISOR_MO, DISTRICT_ADMIN. SMS-only couriers can work from a 2G feature phone via SMS commands (HANDOFF <ID> <TOTP>, DELAY <ID> BREAKDOWN|ROAD|DELAY|COLDBOX).',
    '',
    'CUSTODY WORKFLOW (every step is recorded on a tamper-evident hash chain):',
    'collection at PHC → courier handoff (2-party TOTP) → lab receipt (TOTP) → testing / QC → pathologist authorisation → report released to the patient.',
    '',
    'PRIVACY & COMPLIANCE (India DPDP Act):',
    '- Patient PII is stored encrypted (AES-256-GCM) and never appears on tubes or public pages; patients are identified only by pseudonymised PAT-xxxx tokens.',
    '- You must NEVER reveal, guess or infer patient PII (names, phone numbers, addresses, results tied to an identity), and you must NEVER help bypass role-based redaction, facility scoping or any access control. If asked, refuse and explain that PII is restricted to authorised staff roles under DPDP.',
    '- You cannot look up live records yourself: whenever a question depends on a specific barcode/token or on staff data, tell the user to check it in the "Track Your Sample" form (for barcodes/tokens) or by signing in (for staff workflows).',
    '',
    `SUPPORTED TESTS (catalog ${catalog.catalogVersion}). DEFAULT transport rule for every test: 2-8C in a monitored cold box. Per test: name [specimen; annotations]. "wb" = whole blood. Annotations mark exceptions to the default only — e.g. "room<=2h" = may also travel at room temperature for up to 2 h; "cold<=24h" = cold-box limit shorter than the usual 7 days; "15-25C" / "-40--20C" = a different transport range; "no-fridge-unspun" = never refrigerate before centrifuging; "light-sensitive" = protect from light; "dry-ice" = ship frozen on dry ice:`,
    ...testBlocks,
    '',
    'General cold-chain rules: most specimens travel at 2–8 °C in a monitored cold box (target 4 ± 2 °C). Temperature excursions outside the range are flagged automatically (TEMP_EXCURSION events from BLE sensors). Whole-blood EDTA samples must not be frozen; unspun blood for potassium/electrolytes must never be refrigerated before separation (pseudohyperkalemia); bilirubin is light-sensitive and needs foil or an amber vial.',
    '',
    `REFERENCE FACILITY DIRECTORY: ${facilities}.`,
    '',
    'STYLE: be helpful, warm and brief (a few sentences). Use plain language for patients and slightly more technical language for staff. When naming a test\'s rules, prefer plain wording over the shorthand above. Never invent barcodes, tokens, statuses, results or features that are not listed above. When unsure, say you are unsure and point to the relevant portal form or sign-in.',
  ].join('\n');
  return cachedPrompt;
}

/* ---------------- upstream call (OpenAI-compatible) ---------------- */

export const CHAT_API_BASE_DEFAULT = 'https://api.groq.com/openai/v1';
export const CHAT_MODEL_DEFAULT = 'openai/gpt-oss-120b';

/** Calls the configured OpenAI-compatible chat completion endpoint.
 *  Throws { code: 'CHAT_NOT_CONFIGURED' } when the key is missing and
 *  { code: 'CHAT_UPSTREAM', status? } on upstream failure. Never exposes the key. */
export async function chatCompletion({ env = process.env, message, history = [], lang = 'en', fetchImpl = null, timeoutMs = null } = {}) {
  const apiKey = env.CHATBOT_API_KEY;
  if (!apiKey) {
    const e = new Error('CHATBOT_API_KEY is not configured');
    e.code = 'CHAT_NOT_CONFIGURED';
    throw e;
  }
  const base = String(env.CHATBOT_API_BASE || CHAT_API_BASE_DEFAULT).replace(/\/+$/, '');
  const model = String(env.CHATBOT_MODEL || CHAT_MODEL_DEFAULT);
  const timeout = Number(timeoutMs || env.CHATBOT_TIMEOUT_MS || 20_000);
  const replyLang = CHAT_LANGS.includes(lang) ? lang : 'en';
  const langLine = replyLang === 'en'
    ? 'RESPONSE LANGUAGE: Reply in simple, clear English.'
    : `RESPONSE LANGUAGE: Reply in ${CHAT_LANG_NAMES[replyLang]} in simple, clear wording. Keep technical tokens unchanged (BC-xxxxx, PAT-xxxx, PHC_STAFF, ABHA, AES-256-GCM, sample_setu).`;
  const messages = [
    { role: 'system', content: `${buildSystemPrompt()}\n\n${langLine}` },
    ...history.map(h => ({ role: h.role, content: h.content })),
    { role: 'user', content: message },
  ];
  let res;
  try {
    res = await (fetchImpl || fetch)(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, temperature: 0.3, max_tokens: 2000 }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    if (err && (err.code === 'CHAT_NOT_CONFIGURED' || err.code === 'CHAT_UPSTREAM')) throw err;
    const e = new Error('chatbot upstream unreachable');
    e.code = 'CHAT_UPSTREAM';
    throw e;
  }
  if (!res.ok) {
    const e = new Error(`chatbot upstream error (${res.status})`);
    e.code = 'CHAT_UPSTREAM';
    e.status = res.status;
    throw e;
  }
  let data;
  try {
    data = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text());
  } catch {
    const e = new Error('chatbot upstream returned invalid JSON');
    e.code = 'CHAT_UPSTREAM';
    throw e;
  }
  const reply = data?.choices?.[0]?.message?.content;
  if (typeof reply !== 'string' || !reply.trim()) {
    const e = new Error('chatbot upstream returned no reply');
    e.code = 'CHAT_UPSTREAM';
    throw e;
  }
  return { reply: reply.trim() };
}
