import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as D from './domain.js';
import { signEventCanonical } from './codes.js';
import { sha256Hex } from './sha256.js';
import { apiUrl } from './api.js';
import { buildSeedPatients, LEGACY_PATIENT_CODES } from '../../server/data/seedPatients.js';
import { toggleChecklistItem, addCustomChecklistItem, checklistApplies, canUseDiagnosticChecklist, buildDiagnosticChecklist, checklistProgress, pendingDiagnosisQueue } from './diagnosticChecklist.js';

export const SERVER_ROLE = { collector: 'PHC_STAFF', courier: 'COURIER', labtech: 'LAB_TECH', pathologist: 'PATHOLOGIST', supervisor: 'SUPERVISOR_MO', auditor: 'DISTRICT_ADMIN' };

/** Demo Mode is opt-in only: ?demo=1 or VITE_DEMO_MODE=true. */
export function demoModeFromClient() {
  const queryDemo = typeof window !== 'undefined'
    && new URLSearchParams(window.location.search).get('demo') === '1';
  return queryDemo || import.meta.env?.VITE_DEMO_MODE === 'true';
}
export const DEMO_LOGIN = {
  collector:   { name: 'Asha Verma',   email: 'asha.verma@dharampur.sample-setu',   user_id: 'u-asha-phc',     facility_id: 'Dharampur CHC',       facility_code: 'R-DHR-0001', phone: '+919876543210' },
  courier:     { name: 'Ravi Kumar',   email: 'ravi.kumar@sample-setu',              user_id: 'u-ravi-courier', facility_id: 'COURIER_ROUTE_1',     facility_code: 'R-CRG-0001', phone: '+919876543211' },
  labtech:     { name: 'Meena Joshi',  email: 'meena.joshi@districtlab.sample-setu', user_id: 'u-meena-lab',    facility_id: 'District Lab',        facility_code: 'L-DST-0001', phone: '+919876543212' },
  pathologist: { name: 'Dr. S. Rao',   email: 'dr.rao@districtlab.sample-setu',      user_id: 'u-rao-path',     facility_id: 'District Lab',        facility_code: 'L-DST-0001', phone: '+919876543213' },
  supervisor:  { name: 'Dr. P. Tigga', email: 'dr.tigga@dharampur.sample-setu',      user_id: 'u-tigga-mo',     facility_id: 'Dharampur CHC',       facility_code: 'R-DHR-0001', phone: '+919876543214' },
  auditor:     { name: 'K. Das',       email: 'k.das@district.sample-setu',          user_id: 'u-das-admin',    facility_id: 'District Quality Cell', facility_code: 'R-DQC-0001', phone: '+919876543215' },
};
const AUTH_KEY = 'sample_setu.auth.v1';
function loadAuth() {
  try { const a = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); return a && a.user ? a : null; } catch { return null; }
}
const PATIENTS_KEY = 'sample_setu.patients.v1';
const PATIENT_QUEUE_KEY = 'sample_setu.patient_queue.v1';
const SEEDED_SPECIMEN_IDS = new Set(['BC-00408', 'BC-00409', 'BC-00410', 'BC-00411']);
export const MAX_CACHED_PATIENTS = D.MAX_CACHED_PATIENTS;
const LEGACY_PATIENT_SET = new Set(LEGACY_PATIENT_CODES.map(c => String(c).toUpperCase()));
const REFERENCE_SEED_AT = '2026-12-01T00:00:00.000Z';

/** The 40 deterministic reference patients, tagged so they can be replaced by
 *  real facility rows as soon as the authenticated server feed returns any. */
const REFERENCE_PATIENTS = buildSeedPatients().map(p => ({
  code: p.patient_code,
  name: p.name,
  maskedName: maskName(p.name),
  age: p.age,
  sex: p.sex,
  village: p.village,
  phone: p.phone,
  dob: '',
  familyOrAshaPhone: '',
  bloodGroup: 'Unknown',
  abhaId: '',
  abhaStatus: p.abhaStatus,
  sourceToken: p.sourceToken,
  minorStatus: p.minorStatus,
  guardianName: p.guardianName,
  preferredLanguage: p.preferredLanguage,
  noticePreference: p.noticePreference,
  homeFacility: p.homeFacility,
  facility: p.facility,
  consent: true,
  createdAt: REFERENCE_SEED_AT,
  updatedAt: REFERENCE_SEED_AT,
  lastUsedAt: REFERENCE_SEED_AT,
  referenceSeed: true,
  piiStored: false,
  syncState: 'reference',
}));

export function loadPatientCache(raw) {
  const a = Array.isArray(raw) ? raw : [];
  // Scrub legacy placeholder rows (old dropdown patients) from cached storage.
  return D.capPatientCache(a.filter(p => !LEGACY_PATIENT_SET.has(String(p?.code || p?.patient_code || '').toUpperCase())), MAX_CACHED_PATIENTS);
}

/** Map a decrypted /api/patients row into the local bounded patient cache. */
function serverPatientToCache(sp, prev) {
  return {
    ...(prev || {}),
    code: String(sp.patient_code || sp.code || '').toUpperCase(),
    facility: sp.facility_id || prev?.facility || '',
    ...(sp.pii && typeof sp.pii === 'object' ? sp.pii : {}),
    maskedName: maskName(sp.pii?.name || prev?.name || prev?.maskedName || ''),
    updatedAt: sp.updated_at || prev?.updatedAt || new Date().toISOString(),
    createdAt: sp.created_at || prev?.createdAt || sp.updated_at || new Date().toISOString(),
    lastUsedAt: prev?.lastUsedAt || sp.updated_at || new Date().toISOString(),
    referenceSeed: false,
    piiStored: true, syncState: 'synced',
  };
}
function loadPatients() {
  try { return loadPatientCache(JSON.parse(localStorage.getItem(PATIENTS_KEY) || '[]')); }
  catch { return []; }
}
function loadPendingPatients() {
  try {
    const a = JSON.parse(localStorage.getItem(PATIENT_QUEUE_KEY) || '[]');
    return Array.isArray(a)
      ? a.filter(p => p && D.isPatientCode(p.patient_code || p.code))
          .slice(0, MAX_CACHED_PATIENTS)
          .map(p => ({ ...p, patient_code: String(p.patient_code || p.code).toUpperCase() }))
      : [];
  } catch { return []; }
}
function maskName(name) {
  const s = String(name || '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  if (s.length <= 2) return s[0] + '*';
  return s[0] + '*'.repeat(Math.min(3, Math.max(1, s.length - 2))) + s[s.length - 1];
}
function secureRandom() {
  if (globalThis.crypto?.getRandomValues) {
    const a = globalThis.crypto.getRandomValues(new Uint32Array(1));
    return a[0] / 2 ** 32;
  }
  return Math.random();
}

const KEY = 'sample_setu.v2';
const CHECKLIST_QUEUE_KEY = 'sample_setu.checklist.v1';
const Ctx = createContext(null);

function loadChecklistQueue() {
  try {
    const a = JSON.parse(localStorage.getItem(CHECKLIST_QUEUE_KEY) || '[]');
    return Array.isArray(a) ? a.filter(x => x && x.specimen_id && x.item_id).slice(0, 500) : [];
  } catch { return []; }
}

function load() {
  let st;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) st = D.sanitizeState(JSON.parse(raw)); // corrupt/shape-invalid → seeded recovery, never a crash
  } catch { /* malformed JSON → seed below */ }
  if (!st) st = D.seedState();
  // On boot, trust the real browser connectivity over a stale cached flag so
  // an offline reload keeps queueing custody events as pending.
  if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
    st = { ...st, online: navigator.onLine };
  }
  return st;
}

export function StoreProvider({ children }) {
  const [state, setState] = useState(load);
  const [otpSession, setOtpSession] = useState(null); // {specimenId, otp, stage} — shown once after issue
  const [msg, setMsg] = useState(null); // {kind:'err'|'ok'|'info', text}
  const [auth, setAuthState] = useState(loadAuth);
  const [pendingAuth, setPendingAuth] = useState(null); // PATHOLOGIST step-up challenge (token held until TOTP)
  const [patients, setPatients] = useState(loadPatients); // bounded local patient cache (max 500)
  const [pendingPatients, setPendingPatients] = useState(loadPendingPatients); // offline intake queue
  const [pendingChecklist, setPendingChecklist] = useState(loadChecklistQueue); // offline diagnostic to-do queue
  const pendingTotpRef = useRef(null);
  const setAuth = (a) => { setAuthState(a); try { a ? localStorage.setItem(AUTH_KEY, JSON.stringify(a)) : localStorage.removeItem(AUTH_KEY); } catch {} };

  useEffect(() => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} }, [state]);
  useEffect(() => { try { localStorage.setItem(PATIENTS_KEY, JSON.stringify(D.capPatientCache(patients, MAX_CACHED_PATIENTS))); } catch {} }, [patients]);
  useEffect(() => { try { localStorage.setItem(PATIENT_QUEUE_KEY, JSON.stringify(pendingPatients)); } catch {} }, [pendingPatients]);
  useEffect(() => { try { localStorage.setItem(CHECKLIST_QUEUE_KEY, JSON.stringify(pendingChecklist)); } catch {} }, [pendingChecklist]);

  // Strict session hydration: verify a cached session when the network is up,
  // but never throw away a valid offline session. No default user is ever
  // selected when auth is absent — EntryGate renders AuthScreen.
  useEffect(() => {
    let alive = true;
    if (!auth) return () => { alive = false; };
    if (!auth.token) {
      if (!auth.offline) setAuth({ ...auth, offline: true });
      return () => { alive = false; };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (!auth.offline) setAuth({ ...auth, offline: true });
      return () => { alive = false; };
    }
    (async () => {
      try {
        const resp = await fetch(apiUrl('/api/auth/me'), {
          headers: { Authorization: `Bearer ${auth.token}` },
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(3500) : undefined,
        });
        if (!alive) return;
        if (resp.status === 401 || resp.status === 403) {
          setAuth(null);
          setMsg({ kind: 'err', text: 'Session expired or device revoked — please sign in again.' });
          return;
        }
        const body = await resp.json().catch(() => null);
        if (resp.ok && body?.user) {
          const nextAuth = { ...auth, user: { ...auth.user, ...body.user }, offline: false, routeKeyHex: body.route_key_hex || auth.routeKeyHex || null };
          setAuth(nextAuth);
          const fe = Object.entries(SERVER_ROLE).find(([, v]) => v === body.user.role)?.[0];
          if (fe) setState(s => ({ ...s, role: fe }));
        }
      } catch {
        // Network unreachable → preserve the cached offline session.
        if (alive && !auth.offline) setAuth({ ...auth, offline: true });
      }
    })();
    return () => { alive = false; };
  }, []);

  // Reflect real browser connectivity into the manual simulation baseline.
  useEffect(() => {
    const on = () => setState(s => ({ ...s, online: navigator.onLine }));
    window.addEventListener('online', on); window.addEventListener('offline', on);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', on); };
  }, []);

  // Stage 3: auto-fetch pre-existing patients on boot / sign-in. The reference
  // panel stays available only while the facility feed has no rows yet (or the
  // device is offline); once real facility records arrive they win.
  useEffect(() => {
    let alive = true;
    const role = auth?.user?.role;
    const canList = ['PHC_STAFF', 'SUPERVISOR_MO', 'DISTRICT_ADMIN'].includes(role);
    if (!auth?.token || !canList) return () => { alive = false; };
    const offline = auth.offline === true || (typeof navigator !== 'undefined' && navigator.onLine === false);
    const keepReferenceFallback = () => setPatients(ps => {
      const real = ps.filter(p => !p.referenceSeed);
      return D.capPatientCache(real.length ? real : REFERENCE_PATIENTS);
    });
    if (offline) { keepReferenceFallback(); return () => { alive = false; }; }
    (async () => {
      try {
        const resp = await fetch(apiUrl('/api/patients?limit=200'), {
          headers: { Authorization: `Bearer ${auth.token}` },
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(6000) : undefined,
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const body = await resp.json().catch(() => null);
        if (!alive || !Array.isArray(body?.patients)) return;
        const fetched = body.patients.filter(sp => {
          const code = String(sp?.patient_code || '').toUpperCase();
          return code && !LEGACY_PATIENT_SET.has(code);
        });
        setPatients(ps => {
          const real = ps.filter(p => !p.referenceSeed);
          if (!fetched.length) {
            return D.capPatientCache(real.length ? [...real, ...REFERENCE_PATIENTS] : REFERENCE_PATIENTS);
          }
          const byCode = new Map(real.map(p => [p.code, p]));
          for (const sp of fetched) {
            const code = String(sp.patient_code || '').toUpperCase();
            byCode.set(code, serverPatientToCache(sp, byCode.get(code)));
          }
          return D.capPatientCache([...byCode.values()]);
        });
      } catch {
        // Unreachable API → keep cached rows when available, else the panel.
        if (alive) keepReferenceFallback();
      }
    })();
    return () => { alive = false; };
  }, [auth?.token, auth?.user?.role, auth?.offline, state.online]);

  const api = useMemo(() => {
    const run = (fn, okText) => {
      try {
        const out = fn(state);
        const next = out && out.state !== undefined && out.specimens === undefined ? out.state : out;
        // domain fns return either new state or {state,...}
        const finalState = (out && out.specimens === undefined && out.state && Array.isArray(out.state.specimens)) ? out.state : next;
        setState(finalState);
        if (okText) setMsg({ kind: 'ok', text: typeof okText === 'function' ? okText(out) : okText });
        return out;
      } catch (e) {
        if (e.state) setState(e.state); // ledger/ghost attempt must persist even on failure
        setMsg({ kind: 'err', text: e.message });
        throw e;
      }
    };
    // Fire-and-forget server sync for every online clinical action.
    const runSynced = (fn, okText) => {
      const out = run(fn, okText);
      const next = out && Array.isArray(out.specimens) ? out : out?.state;
      if (auth?.token && state.online && next) void performSync(next);
      return out;
    };
    const role = state.role, actor = D.ROLES[role].actor;
    const demoMode = demoModeFromClient();
    // Diagnostic to-do attribution: prefer the signed-in staff identity.
    const diagActor = () => auth?.user?.name || auth?.user?.email || actor;
    const diagRole = () => (auth?.user?.role && Object.values(SERVER_ROLE).includes(auth.user.role))
      ? Object.entries(SERVER_ROLE).find(([, v]) => v === auth.user.role)[0]
      : role;
    const pushChecklist = (specimenId, itemId, kind, label, done, doneAt) => {
      setPendingChecklist(q => [
        ...q.filter(x => !(x.specimen_id === specimenId && x.item_id === itemId)),
        { specimen_id: specimenId, item_id: itemId, kind, label, done, done_at: doneAt },
      ].slice(-500));
    };
    const authPayload = (body) => ({ user: body.user, token: body.token, deviceId: body.device.device_id, secretHex: body.device.secret_hex, routeKeyHex: body.route_key_hex || null, offline: false });
    const applyAuth = (a) => {
      setAuth(a);
      const fe = Object.entries(SERVER_ROLE).find(([, v]) => v === a.user?.role)?.[0];
      if (fe) setState(s => ({ ...s, role: fe }));
    };
    const patientFetchSignal = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(6000) : undefined);
    const applyServerPatient = serverPatientToCache;
    const performSync = async (st) => {
      let patientNote = '';
      // 0) Flush offline diagnostic to-do actions (clinical task state, NOT
      //    custody events — the hash chain is untouched by checklist work).
      if (st.online && auth?.token && pendingChecklist.length) {
        const remaining = [];
        for (const q of pendingChecklist) {
          try {
            const resp = await fetch('/api/checklist', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
              signal: patientFetchSignal(),
              body: JSON.stringify(q),
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          } catch { remaining.push(q); }
        }
        if (remaining.length !== pendingChecklist.length) setPendingChecklist(remaining);
      }
      // 1) Flush offline patient registrations BEFORE custody events. The
      //    encrypted intake row must exist before a COLLECTED event references it.
      let queue = pendingPatients;
      if (st.online && auth?.token && queue.length) {
        const remaining = []; const syncedCodes = [];
        for (const q of queue) {
          try {
            const resp = await fetch(apiUrl('/api/patients'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
              signal: patientFetchSignal(),
              body: JSON.stringify({ patient_code: q.patient_code, facility_id: q.facility_id, pii: q.pii || {} }),
            });
            const body = await resp.json().catch(() => null);
            if (!resp.ok) throw new Error(body?.error || `HTTP ${resp.status}`);
            syncedCodes.push(q.patient_code);
          } catch { remaining.push(q); }
        }
        queue = remaining;
        if (syncedCodes.length) {
          setPendingPatients(remaining);
          setPatients(ps => D.capPatientCache(ps.map(p => syncedCodes.includes(p.code)
            ? { ...p, piiStored: true, syncState: 'synced', updatedAt: new Date().toISOString() } : p)));
          patientNote += `${syncedCodes.length} queued patient registration(s) encrypted on the server. `;
        }
      }
      // 2) Pull facility-scoped delta updates (bounded at 500).
      if (st.online && auth?.token) {
        try {
          const since = patients.reduce((max, p) => {
            const t = Date.parse(p.updatedAt || p.createdAt || 0);
            return Number.isFinite(t) && t > max ? t : max;
          }, 0);
          const qs = new URLSearchParams({ limit: '500' });
          if (since) qs.set('since', new Date(since).toISOString());
          const resp = await fetch(apiUrl(`/api/patients?${qs.toString()}`), {
            headers: { Authorization: `Bearer ${auth.token}` }, signal: patientFetchSignal(),
          });
          const body = await resp.json().catch(() => null);
          if (resp.ok && Array.isArray(body?.patients) && body.patients.length) {
            setPatients(ps => {
              const byCode = new Map(ps.map(p => [p.code, p]));
              for (const sp of body.patients) {
                const code = String(sp.patient_code || '').toUpperCase();
                if (code) byCode.set(code, applyServerPatient(sp, byCode.get(code)));
              }
              return D.capPatientCache([...byCode.values()]);
            });
            patientNote += `${body.patients.length} patient delta update(s) pulled. `;
          }
        } catch { /* offline/403 → keep the bounded local cache */ }
      }
      // 3) Flush the hash-chained custody ledger. Pending local events are
      //    rebased onto the server's global chain head before sending, with one
      //    automatic retry if a cross-device seq/link race slips through.
      const pending = st.ledger.filter(e => e.sync === 'pending').sort((a, b) => a.seq - b.seq);
      if (st.online && pending.length) {
        const fetchHead = async () => {
          try {
            const r = await fetch(apiUrl('/api/ledger/head'), {
              headers: { Authorization: `Bearer ${auth?.token || ''}` }, signal: patientFetchSignal(),
            });
            if (!r.ok) return null;
            const b = await r.json().catch(() => null);
            return Number.isInteger(b?.seq) && typeof b?.prev_hash === 'string'
              ? { seq: b.seq, prevHash: b.prev_hash } : null;
          } catch { return null; }
        };
        const rebase = (events, head) => {
          let seq = head.seq + 1, prevHash = head.prevHash;
          return [...events].sort((a, b) => a.seq - b.seq).map(ev => {
            const next = { ...ev, seq, prevHash };
            prevHash = D.hashEvent(next);
            next.hash = prevHash;
            seq++;
            return next;
          });
        };
        let sendEvents = pending;
        const head0 = await fetchHead();
        if (head0 && (pending[0].seq !== head0.seq + 1 || pending[0].prevHash !== head0.prevHash)) {
          sendEvents = rebase(pending, head0);
        }
        let resp = null, body = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const signedPending = sendEvents.map(e => auth?.secretHex
              ? { ...e, device_id: auth.deviceId, signature: signEventCanonical(e, auth.secretHex) } : e);
            resp = await fetch(apiUrl('/api/sync/events'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...(auth?.token ? { Authorization: `Bearer ${auth.token}` } : {}) },
              body: JSON.stringify({ events: signedPending, totp_2fa_code: pendingTotpRef.current }),
            });
            pendingTotpRef.current = null;
            body = await resp.json().catch(() => null);
            if (resp.ok && body) break;
            const reasons = (body?.rejected || []).map(r => r.reason).join('; ');
            if (attempt === 0 && /seq gap|broken prev_hash|no predecessor/i.test(reasons)) {
              const head = await fetchHead();
              if (head) { sendEvents = rebase(pending, head); continue; }
            }
            break;
          } catch { resp = null; body = null; break; }
        }
        if (resp?.ok && body) {
          const rebasedByHash = new Map(pending.map((e, i) => [e.hash, sendEvents[i] || e]));
          setState(s => ({
            ...s,
            ledger: s.ledger.map(e => {
              const rebased = rebasedByHash.get(e.hash);
              return rebased ? { ...rebased, sync: 'synced' } : e;
            }),
          }));
          setMsg({ kind: 'ok', text: `${patientNote}Server sync: ${body.inserted} event(s) inserted, ${body.duplicates} duplicate(s) already known${body.clockSkewFlags ? `, ${body.clockSkewFlags} clock-skew flag(s)` : ''}. Reconciled by hash-chain order.` });
          return;
        }
        if (body?.rejected?.length) {
          setMsg({ kind: 'err', text: `Server rejected sync: ${body.rejected.map(r => r.reason).join('; ')} — events kept pending locally.` });
          return;
        }
        if (auth?.token && st.online) {
          setMsg({ kind: 'info', text: `${patientNote}Server unreachable — ${pending.length} pending event(s) kept for retry.` });
          return;
        }
      }
      const out = D.syncNow(st);
      setState(out.state);
      setMsg({ kind: 'ok', text: `${patientNote}${out.synced} pending event(s) synced locally (offline mode — backend unreachable)${out.duplicatesRemoved ? `, ${out.duplicatesRemoved} duplicate event(s) dropped by hash` : ''}. Order is hash-chain order, not arrival time.` });
    };
    return {
      state, msg, setMsg, otpSession, setOtpSession, auth, pendingAuth, patients, pendingPatients, MAX_CACHED_PATIENTS,
      touchPatient: (code) => setPatients(ps => D.capPatientCache(ps.map(p =>
        p.code === code ? { ...p, lastUsedAt: new Date().toISOString() } : p))),
      createPatient: async (input = {}) => {
        const {
          name, age, dob, sex, phone, familyOrAshaPhone, village,
          bloodGroup = 'Unknown', abhaId, preferredLanguage, noticePreference, guardianName, consent = false,
        } = input;
        const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
        if (cleanName.length < 2 || cleanName.length > 100) {
          setMsg({ kind: 'err', text: 'Enter the patient name (2–100 characters) before creating a PAT token.' });
          return null;
        }
        const facility = auth?.user?.facility_id || D.ROLES[state.role].home;
        const now = new Date().toISOString();
        const pii = {
          name: cleanName,
          ...(String(age || '').trim() ? { age: String(age).trim() } : {}),
          ...(String(dob || '').trim() ? { dob: String(dob).trim() } : {}),
          ...(String(sex || '').trim() ? { sex: String(sex).trim() } : {}),
          ...(String(phone || '').trim() ? { phone: String(phone).trim() } : {}),
          ...(String(familyOrAshaPhone || '').trim() ? { familyOrAshaPhone: String(familyOrAshaPhone).trim() } : {}),
          ...(String(village || '').trim() ? { village: String(village).trim() } : {}),
          bloodGroup: String(bloodGroup || 'Unknown').trim() || 'Unknown',
          ...(String(abhaId || '').trim() ? { abhaId: String(abhaId).replace(/\s+/g, '') } : {}),
          ...(String(preferredLanguage || '').trim() ? { preferredLanguage: String(preferredLanguage).trim() } : {}),
          ...(String(noticePreference || '').trim() ? { noticePreference: String(noticePreference).trim() } : {}),
          ...(String(guardianName || '').trim() ? { guardianName: String(guardianName).trim() } : {}),
          consent: Boolean(consent),
        };
        const code = D.generateCrockfordPid(
          facility,
          [...patients.map(p => p.code), ...pendingPatients.map(p => p.patient_code), ...state.specimens.map(s => s.patCode)],
          secureRandom,
        );
        let stored = false, reason = '', serverUpdatedAt = null;
        if (state.online && auth?.token) {
          try {
            const resp = await fetch(apiUrl('/api/patients'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
              signal: patientFetchSignal(),
              body: JSON.stringify({ patient_code: code, facility_id: facility, pii }),
            });
            const body = await resp.json().catch(() => null);
            if (!resp.ok) throw new Error(body?.error || `HTTP ${resp.status}`);
            stored = true;
            serverUpdatedAt = body?.updated_at || null;
          } catch (e) { reason = e.message; }
        } else {
          reason = state.online ? 'no signed-in PHC account' : 'offline';
        }
        const rec = {
          code, name: cleanName, maskedName: maskName(cleanName),
          age: pii.age, dob: pii.dob, sex: pii.sex, phone: pii.phone,
          familyOrAshaPhone: pii.familyOrAshaPhone, village: pii.village,
          bloodGroup: pii.bloodGroup, abhaId: pii.abhaId,
          preferredLanguage: pii.preferredLanguage, noticePreference: pii.noticePreference,
          guardianName: pii.guardianName,
          consent: Boolean(consent),
          facility, createdAt: now, updatedAt: serverUpdatedAt || now, lastUsedAt: now,
          piiStored: stored, syncState: stored ? 'synced' : 'pending',
        };
        setPatients(ps => D.capPatientCache([rec, ...ps.filter(p => p.code !== code)]));
        if (!stored) {
          setPendingPatients(q => [{ patient_code: code, facility_id: facility, pii, queued_at: now }, ...q.filter(x => x.patient_code !== code)].slice(0, MAX_CACHED_PATIENTS));
          setMsg({ kind: 'info', text: `New patient ${code} created offline (${reason}) and queued for encrypted sync. The PHC can collect and hand off now.` });
        } else {
          setPendingPatients(q => q.filter(x => x.patient_code !== code));
          setMsg({ kind: 'ok', text: `New patient ${code} created · full PII encrypted at rest (AES-256-GCM); the tube carries only the pseudonym.` });
        }
        return rec;
      },
      findDuplicate: (fields) => D.findSoftDuplicate(patients, fields),
      bootstrapInstance: async (payload = {}) => {
        try {
          const resp = await fetch(apiUrl('/api/system/bootstrap'), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: patientFetchSignal(), body: JSON.stringify(payload),
          });
          const body = await resp.json().catch(() => null);
          if (!resp.ok) {
            return { ok: false, status: resp.status, error: body?.error || `Bootstrap failed (HTTP ${resp.status})` };
          }
          applyAuth(authPayload(body));
          setMsg({ kind: 'ok', text: `Instance initialised for ${body.user.email} · DISTRICT_ADMIN @ ${body.user.facility_id}.` });
          return { ok: true, status: resp.status, body };
        } catch {
          return { ok: false, status: 0, error: 'Bootstrap needs a reachable API server. Check the connection and try again.' };
        }
      },
      registerFacility: async (payload = {}) => {
        try {
          const resp = await fetch(apiUrl('/api/facilities/register'), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: patientFetchSignal(), body: JSON.stringify(payload),
          });
          const body = await resp.json().catch(() => null);
          if (!resp.ok) {
            return { ok: false, status: resp.status, error: body?.error || 'Registration failed' };
          }
          let auth = null;
          if (resp.status === 201 && body?.token) {
            auth = authPayload(body);
            setMsg({ kind: 'ok', text: `Facility approved · ${body.user.role} @ ${body.user.facility_id}.` });
          } else if (body?.request_id) {
            setMsg({ kind: 'info', text: `Registration submitted (${body.request_id}) — awaiting District Admin approval.` });
          }
          return { ok: true, status: resp.status, body, auth };
        } catch {
          return { ok: false, status: 0, error: 'Facility registration needs a reachable API server. Check the connection and try again.' };
        }
      },
      demoLogin: async (feRole) => {
        const acct = DEMO_LOGIN[feRole];
        const device_id = `demo-device-${feRole}`;
        try {
          const resp = await fetch(apiUrl('/api/auth/login'), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: acct.email, password: 'Demo@1234', device_id }),
          });
          const body = await resp.json().catch(() => null);
          if (!resp.ok || !body?.token) throw new Error(body?.error || 'login failed');
          setAuth({ user: body.user, token: body.token, deviceId: body.device.device_id, secretHex: body.device.secret_hex, routeKeyHex: body.route_key_hex || null, offline: false });
          setMsg({ kind: 'ok', text: `Signed in (server-verified): ${body.user.email} · ${body.user.role} @ ${body.user.facility_id} · device ${body.device.device_id}` });
        } catch {
          setAuth({ user: {
            user_id: acct.user_id, name: acct.name || null, email: acct.email, phone: acct.phone || null,
            role: SERVER_ROLE[feRole], facility_id: acct.facility_id,
            district_id: 'Chhattisgarh', facility_code: acct.facility_code || null,
          }, token: null, deviceId: device_id, secretHex: sha256Hex(`${acct.email}|${device_id}|offline-demo`), routeKeyHex: null, offline: true });
          setMsg({ kind: 'info', text: `API server unreachable — offline demo session for ${acct.email} (local fallback; run 'npm run server' for real JWT + provisioning).` });
        }
        setState(s => ({ ...s, role: feRole }));
      },
      loginWith: async (identifier, password) => {
        const device_id = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        const resp = await fetch(apiUrl('/api/auth/login'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier, password, device_id }),
        }).catch(() => null);
        const body = resp ? await resp.json().catch(() => null) : null;
        if (!resp?.ok || !body?.token) {
          setMsg({ kind: 'err', text: `Sign-in failed: ${body?.error || 'API server unreachable — use Demo Mode below or check your connection.'}` });
          return { ok: false, status: resp?.status || 0, error: body?.error || 'API unreachable' };
        }
        const nextAuth = authPayload(body);
        if (body.requires_2fa) {
          setPendingAuth(nextAuth);
          setMsg({ kind: 'info', text: 'Password verified. Enter the 6-digit TOTP from your authenticator to finish sign-in.' });
          return { ok: true, requires2fa: true, user: body.user };
        }
        applyAuth(nextAuth);
        setMsg({ kind: 'ok', text: `Signed in: ${body.user.email} · ${body.user.role} @ ${body.user.facility_id}` });
        return { ok: true, requires2fa: false, user: body.user };
      },
      verifyStepUp: async (code) => {
        if (!pendingAuth?.token) return false;
        const resp = await fetch(apiUrl('/api/auth/step-up'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pendingAuth.token}` },
          body: JSON.stringify({ totp_2fa_code: code }),
        }).catch(() => null);
        const body = resp ? await resp.json().catch(() => null) : null;
        if (!resp?.ok) {
          setMsg({ kind: 'err', text: `2FA verification failed: ${body?.error || 'API unreachable'}` });
          return false;
        }
        applyAuth(pendingAuth);
        setPendingAuth(null);
        setMsg({ kind: 'ok', text: `Signed in with 2FA: ${pendingAuth.user.email} · ${pendingAuth.user.role} @ ${pendingAuth.user.facility_id}` });
        return true;
      },
      cancelStepUp: () => { setPendingAuth(null); setMsg({ kind: 'info', text: '2FA sign-in cancelled.' }); },
      lookupInvite: async (code) => {
        try {
          const r = await fetch(apiUrl(`/api/auth/invite/${encodeURIComponent(code)}`));
          const body = await r.json().catch(() => null);
          return { status: r.status, body };
        } catch { return { status: 0, body: { error: 'API unreachable — invite activation needs connectivity.' } }; }
      },
      activateInvite: async ({ code, password }) => {
        const device_id = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        const resp = await fetch(apiUrl('/api/auth/activate'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, password, device_id }),
        }).catch(() => null);
        const body = resp ? await resp.json().catch(() => null) : null;
        if (!resp?.ok || !body?.token) {
          const error = body?.error || 'API unreachable — try again when connected.';
          setMsg({ kind: 'err', text: `Activation failed: ${error}` });
          return { ok: false, status: resp?.status || 0, error };
        }
        return {
          ok: true, status: resp.status,
          auth: authPayload(body),
          user: body.user,
          totpSetupSecret: body.totp_setup_secret || null,
        };
      },
      completeLogin: (nextAuth) => {
        applyAuth(nextAuth);
        setPendingAuth(null);
        setMsg({ kind: 'ok', text: `Account activated: ${nextAuth.user.email} · ${nextAuth.user.role} @ ${nextAuth.user.facility_id}` });
      },
      signOut: () => { setPendingAuth(null); setAuth(null); setMsg({ kind: 'info', text: 'Signed out. Staff must sign in again; demo switching remains available.' }); },
      setRole: r => setState(s => ({ ...s, role: r })),
      setOnline: v => { setState(s => ({ ...s, online: v })); setMsg({ kind: 'info', text: v ? 'You are ONLINE. Pending ledger events can now sync to the district server.' : 'You are OFFLINE (simulated disconnect). Collection, handoff and lab work continue locally; events queue as pending.' }); },
      resetDemo: () => { const s = D.seedState(); setState(s); setOtpSession(null); setMsg({ kind: 'ok', text: 'Demo data reset to the seeded chain (BC-00408…BC-00411).' }); },
      collect: (input) => runSynced(() => {
        const out = D.createSpecimen(state, input, actor, role);
        setOtpSession(null);
        return out;
      }, out => `Specimen ${out.specimen.id} registered with permanent barcode ${out.specimen.id}. Print/affix the tamper-evident label, then issue the handoff OTP when the courier arrives.`),
      issueOtp: (id) => run(() => {
        const out = D.generateOtp(state, id, actor, role);
        setOtpSession({ specimenId: id, otp: out.otp });
        return out;
      }, out => `TOTP issued (valid ~60–90s incl. ±1 window for clock drift): ${out.otp}. Read it to the receiver verbally — no internet/SMS needed; their device recomputes the same HMAC code locally.`),
      acceptOtp: (id, otp, packet = null) => runSynced(() => D.acceptHandoff(state, id, otp, actor, role, packet),
        '2-party handoff verified in the ledger. Custody transferred.'),
      confirmPacketReceipt: (id, packet, mode = null) => runSynced(
        () => D.completeCourierScanHandoff(state, id, actor, role, packet, { mode }),
        out => `2-factor scan verified for ${id} · ${out.specimens.find(s => s.id === id)?.status || 'updated'}.`),
      confirmPacketReceiptMany: (ids, packet, mode = null) => runSynced(() => {
        let st = state;
        for (const id of ids) st = D.completeCourierScanHandoff(st, id, actor, role, packet, { mode });
        return st;
      }, out => `2-factor scan verified for ${ids.length} tube(s) · updated to ${mode === 'RECEIVED' ? 'RECEIVED' : 'WITH_COURIER'}.`),
      recordTemp: (id, temp) => runSynced(() => D.recordTemp(state, id, temp, actor, role),
        out => {
          const s = out.specimens.find(x => x.id === id);
          const w = D.tempWindowFor(s.testType);
          const frozen = w.maxC < 0;
          const bad = Number(temp) < w.minC || Number(temp) > w.maxC || (!frozen && w.doNotRefrigerate && Number(temp) <= 8);
          return bad ? `EXCURSION: ${temp}°C is outside ${w.minC}–${w.maxC}°C for ${s.testType}. Specimen flagged — human review required.` : `Temperature ${temp}°C recorded within the ${w.minC}–${w.maxC}°C window.`;
        }),
      enterResult: (id, text) => runSynced(() => D.enterResult(state, id, text, actor, role),
        'Result locked. It is now edit-proof (hash-chained); only the Authorising Pathologist can release it.'),
      authorise: (id, totpCode) => { pendingTotpRef.current = totpCode || null; return runSynced(() => D.authorise(state, id, actor, role),
        'Report authorised. The patient can now verify it with barcode + patient code — and only this authorised version.'); },
      patientLookupRemote: async (specimenId, patientCode) => {
        try {
          const r = await fetch(apiUrl('/api/patient-lookup'), { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ specimen_id: specimenId, patient_code: patientCode }) });
          if (r.status === 404) return { notFound: true };
          if (!r.ok) return null;
          return await r.json();
        } catch { return null; } // unreachable → caller falls back to D.patientLookup local gate
      },
      quarantine: (id, reason) => runSynced(() => D.quarantine(state, id, actor, role, reason),
        'Specimen quarantined for recollection. The failure stays permanently in the ledger.'),
      sync: () => performSync(state),
      /** Server-side match check: QR metadata + physical tube ID vs DB projection. */
      verifyCourierScan: async (id, packet) => {
        if (!auth?.token) return null;
        try {
          const resp = await fetch(apiUrl(`/api/specimens/${encodeURIComponent(id)}/scan-verify`), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
            signal: patientFetchSignal(),
            body: JSON.stringify({ barcode: id, packet }),
          });
          const body = await resp.json().catch(() => null);
          if (!body) return null;
          return { ...body, ok: resp.ok && body.ok !== false };
        } catch { return null; }
      },
      /** Hydrate real server projections + custody events. Never throws offline. */
      refreshSpecimens: async () => {
        if (!auth?.token) return { ok: false, reason: 'not signed in' };
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, reason: 'offline' };
        try {
          const resp = await fetch(apiUrl('/api/specimens'), {
            headers: { Authorization: `Bearer ${auth.token}` }, signal: patientFetchSignal(),
          });
          if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}` };
          const body = await resp.json().catch(() => null);
          if (!Array.isArray(body?.specimens)) return { ok: false, reason: 'unexpected response' };
          const serverRows = body.specimens;
          const serverLedger = serverRows.flatMap(r => Array.isArray(r.events) ? r.events : []).map(e => ({
            seq: e.seq, specimenId: e.specimen_id, type: e.event_type,
            actor: e.actor_id, role: e.role, ts: e.device_ts,
            payload: e.payload_json?.text ?? e.payload ?? '',
            prevHash: e.prev_hash, hash: e.event_hash,
            otpHash: null, sync: 'synced',
          }));
          setState(s => {
            const dropSeeds = !demoMode && serverRows.length > 0;
            const byId = new Map(s.specimens
              .filter(x => !(dropSeeds && SEEDED_SPECIMEN_IDS.has(x.id)))
              .map(x => [x.id, x]));
            for (const r of serverRows) {
              if (!r?.specimen_id) continue;
              const prev = byId.get(r.specimen_id) || {};
              byId.set(r.specimen_id, {
                ...prev,
                id: r.specimen_id,
                status: r.status || prev.status || 'COLLECTED',
                assignedLab: r.assigned_lab || prev.assignedLab || 'District Lab',
                phc: r.phc || prev.phc || 'PHC',
                patCode: r.pat_code || prev.patCode || '',
                testType: r.test_type || prev.testType || 'Laboratory study',
                collectedAt: r.collected_at || prev.collectedAt || r.updated_at || new Date().toISOString(),
                dispatchedAt: r.dispatched_at || prev.dispatchedAt || null,
                receivedAt: r.received_at || prev.receivedAt || null,
                volumeMl: r.volume_ml ?? prev.volumeMl ?? null,
                sealIntact: r.seal_intact ?? prev.sealIntact ?? true,
                tempReadings: Array.isArray(r.temp_readings) ? r.temp_readings : (prev.tempReadings || []),
                excursion: r.excursion === true || prev.excursion === true,
                qc: r.qc || prev.qc || null,
                result: r.result_text ?? prev.result ?? null,
                resultHash: r.result_hash ?? prev.resultHash ?? null,
                authorisedBy: r.authorised_by ?? prev.authorisedBy ?? null,
                authorisedAt: r.authorised_at ?? prev.authorisedAt ?? null,
                courier: r.courier ?? prev.courier ?? null,
                recollectionOf: r.recollection_of ?? prev.recollectionOf ?? null,
                holder: prev.holder || null,
                pendingOtpHash: prev.pendingOtpHash || null,
                pendingOtpCounter: prev.pendingOtpCounter || null,
                handoffStage: prev.handoffStage || 0,
                preSealConfirmed: prev.preSealConfirmed ?? true,
                lastEventHash: r.last_event_hash || prev.lastEventHash || null,
                lastSeq: r.last_seq ?? prev.lastSeq ?? null,
              });
            }
            const syncedByHash = new Map(
              s.ledger.filter(e => e.sync !== 'pending')
                .filter(e => !(dropSeeds && SEEDED_SPECIMEN_IDS.has(e.specimenId)))
                .map(e => [e.hash, e]),
            );
            for (const ev of serverLedger) if (ev.hash) syncedByHash.set(ev.hash, ev);
            const pending = s.ledger.filter(e => e.sync === 'pending');
            const synced = [...syncedByHash.values()].sort((a, b) => a.seq - b.seq);
            return { ...s, specimens: [...byId.values()], ledger: [...synced, ...pending] };
          });
          return { ok: true, count: serverRows.length };
        } catch (e) {
          return { ok: false, reason: e?.message || 'offline' };
        }
      },
      tamper: () => run(() => D.simulateTamper(state),
        'A past RESULT_LOCKED event was silently edited (auditor simulation). Run “Verify chain” — it must now FAIL at that sequence number.'),
      qcAccept: (id) => runSynced(() => D.qcAccept(state, id, actor, role), 'QC accepted — specimen released to testing. Result entry is now unlocked for the Lab Technician.'),
      qcReject: (id, reason, bmwBagRef) => runSynced(() => D.qcReject(state, id, reason, actor, role, bmwBagRef), out => {
        const s = out.specimens.find(x => x.id === id);
        return `Specimen REJECTED at QC (${s.qc?.code ? `${s.qc.code}: ` : ''}${s.qc?.reason || reason})${s.qc?.bmwBagRef ? ` · BMW ${s.qc.bmwBagRef}` : ''}. Terminal — recollection is required.`;
      }),
      reportDelay: (id, data) => run(() => D.reportDelay(state, id, data, actor, role), 'Delay/breach reported to the chain. Note: location is context only — custody still relies on the next TOTP handoff.'),
      confirmPreSeal: (id, volume) => runSynced(() => D.confirmPreSeal(state, id, volume, actor, role), 'Pre-seal check confirmed for the recollected specimen — it can now be handed off.'),
      orderRecollection: (id) => runSynced(() => D.orderRecollection(state, id, actor, role), out => `Recollection ordered. New tube ${out.specimen.id} created (linked to ${out.supersededId}); the PHC collector must confirm its pre-seal volume/cold-pack check before dispatch.`),
      reassign: (id, data) => runSynced(() => D.reassign(state, id, data, actor, role), 'Reassignment recorded in the ledger (supervisor). The specimen stays in the pipeline under its new lab/courier.'),
      reconcile: () => run(() => D.reconcile(state), out => out.removed ? `Reconciled: ${out.removed} duplicate event packet(s) dropped by hash; chain re-sequenced. No specimen data changed.` : 'No duplicates found — every event hash is unique.'),
      duplicatePacket: () => run(() => D.simulateDuplicate(state), 'A duplicate sync packet arrived (same event hash twice — e.g. courier and PHC both synced offline). Verify chain will fail until you Reconcile.'),
      /* ---- Diagnostic To-Do Checklist (clinical; offline-first, RBAC-gated) ---- */
      canUseChecklist: canUseDiagnosticChecklist(role),
      toggleDiagTodo: (specimenId, itemId, done) => {
        if (!canUseDiagnosticChecklist(role)) {
          setMsg({ kind: 'err', text: 'Diagnostic checklist actions require LAB_TECH, PATHOLOGIST or SUPERVISOR_MO.' });
          return null;
        }
        const spec = state.specimens.find(s => s.id === specimenId);
        if (!spec || !checklistApplies(spec)) {
          setMsg({ kind: 'err', text: 'The diagnostic to-do list exists once the specimen is received at the lab.' });
          return null;
        }
        const who = diagActor(), asRole = diagRole();
        try {
          const next = toggleChecklistItem(spec, itemId, { actor: who, role: asRole, done });
          setState(s => ({ ...s, specimens: s.specimens.map(x => x.id === specimenId ? next : x) }));
          const built = buildDiagnosticChecklist(next, { role: asRole });
          const p = checklistProgress(built.items);
          setMsg({ kind: 'ok', text: `To-do ${done ? 'completed' : 'reopened'} by ${who} (${SERVER_ROLE[asRole] || asRole}) — ${p.done}/${p.total} done.` });
          pushChecklist(specimenId, itemId, 'manual', '', Boolean(done), new Date().toISOString());
          return next;
        } catch (e) {
          setMsg({ kind: 'err', text: e.message });
          return null;
        }
      },
      addDiagTodo: (specimenId, label) => {
        if (!canUseDiagnosticChecklist(role)) {
          setMsg({ kind: 'err', text: 'Diagnostic checklist actions require LAB_TECH, PATHOLOGIST or SUPERVISOR_MO.' });
          return null;
        }
        const spec = state.specimens.find(s => s.id === specimenId);
        if (!spec || !checklistApplies(spec)) {
          setMsg({ kind: 'err', text: 'The diagnostic to-do list exists once the specimen is received at the lab.' });
          return null;
        }
        const who = diagActor(), asRole = diagRole();
        try {
          const next = addCustomChecklistItem(spec, label, { actor: who, role: asRole });
          setState(s => ({ ...s, specimens: s.specimens.map(x => x.id === specimenId ? next : x) }));
          const last = next.testChecklist.custom[next.testChecklist.custom.length - 1];
          setMsg({ kind: 'ok', text: `Diagnostic follow-up added by ${who}: “${last.label}”` });
          pushChecklist(specimenId, last.id, 'custom', last.label, false, last.doneAt);
          return next;
        } catch (e) {
          setMsg({ kind: 'err', text: e.message });
          return null;
        }
      },
      diagChecklist: (spec) => buildDiagnosticChecklist(spec, { role }),
      diagQueue: pendingDiagnosisQueue(state.specimens, { role }),
    };
  }, [state, msg, otpSession, patients, pendingPatients, pendingChecklist, auth, pendingAuth]);

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}
export const useStore = () => useContext(Ctx);
