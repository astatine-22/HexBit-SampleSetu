import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as D from './domain.js';
import { signEventCanonical } from './codes.js';
import { sha256Hex } from './sha256.js';

export const SERVER_ROLE = { collector: 'PHC_STAFF', courier: 'COURIER', labtech: 'LAB_TECH', pathologist: 'PATHOLOGIST', supervisor: 'SUPERVISOR_MO', auditor: 'DISTRICT_ADMIN' };
export const DEMO_LOGIN = {
  collector:   { email: 'asha.verma@dharampur.sample-setu',   user_id: 'u-asha-phc',     facility_id: 'Dharampur CHC' },
  courier:     { email: 'ravi.kumar@sample-setu',              user_id: 'u-ravi-courier', facility_id: 'COURIER_ROUTE_1' },
  labtech:     { email: 'meena.joshi@districtlab.sample-setu', user_id: 'u-meena-lab',    facility_id: 'District Lab' },
  pathologist: { email: 'dr.rao@districtlab.sample-setu',      user_id: 'u-rao-path',     facility_id: 'District Lab' },
  supervisor:  { email: 'dr.tigga@dharampur.sample-setu',      user_id: 'u-tigga-mo',     facility_id: 'Dharampur CHC' },
  auditor:     { email: 'k.das@district.sample-setu',          user_id: 'u-das-admin',    facility_id: 'District Quality Cell' },
};
const AUTH_KEY = 'sample_setu.auth.v1';
function loadAuth() {
  try { const a = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); return a && a.user ? a : null; } catch { return null; }
}

const KEY = 'sample_setu.v2';
const Ctx = createContext(null);

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return D.sanitizeState(JSON.parse(raw)); // corrupt/shape-invalid → seeded recovery, never a crash
  } catch { /* malformed JSON → seed below */ }
  return D.seedState();
}

export function StoreProvider({ children }) {
  const [state, setState] = useState(load);
  const [otpSession, setOtpSession] = useState(null); // {specimenId, otp, stage} — shown once after issue
  const [msg, setMsg] = useState(null); // {kind:'err'|'ok'|'info', text}
  const [auth, setAuthState] = useState(loadAuth);
  const pendingTotpRef = useRef(null);
  const setAuth = (a) => { setAuthState(a); try { a ? localStorage.setItem(AUTH_KEY, JSON.stringify(a)) : localStorage.removeItem(AUTH_KEY); } catch {} };

  useEffect(() => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} }, [state]);

  // Reflect real browser connectivity into the manual simulation baseline.
  useEffect(() => {
    const on = () => setState(s => ({ ...s, online: navigator.onLine }));
    window.addEventListener('online', on); window.addEventListener('offline', on);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', on); };
  }, []);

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
    const role = state.role, actor = D.ROLES[role].actor;
    const performSync = async (st) => {
      const pending = st.ledger.filter(e => e.sync === 'pending');
      if (st.online && pending.length) {
        try {
          const signedPending = pending.map(e => auth?.secretHex
            ? { ...e, device_id: auth.deviceId, signature: signEventCanonical(e, auth.secretHex) } : e);
          const resp = await fetch('/api/sync/events', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(auth?.token ? { Authorization: `Bearer ${auth.token}` } : {}) },
            body: JSON.stringify({ events: signedPending, totp_2fa_code: pendingTotpRef.current }),
          });
          pendingTotpRef.current = null;
          const body = await resp.json().catch(() => null);
          if (resp.ok && body) {
            const hashes = new Set(pending.map(e => e.hash));
            setState(s => ({ ...s, ledger: s.ledger.map(e => hashes.has(e.hash) ? { ...e, sync: 'synced' } : e) }));
            setMsg({ kind: 'ok', text: `Server sync: ${body.inserted} event(s) inserted, ${body.duplicates} duplicate(s) already known${body.clockSkewFlags ? `, ${body.clockSkewFlags} clock-skew flag(s)` : ''}. Reconciled by hash-chain order.` });
            return;
          }
          if (body?.rejected?.length) {
            setMsg({ kind: 'err', text: `Server rejected sync: ${body.rejected.map(r => r.reason).join('; ')} — events kept pending locally.` });
            return;
          }
          throw new Error('unexpected response');
        } catch { /* backend unreachable → graceful local demo sync below */ }
      }
      const out = D.syncNow(st);
      setState(out.state);
      setMsg({ kind: 'ok', text: `${out.synced} pending event(s) synced locally (demo mode — backend unreachable)${out.duplicatesRemoved ? `, ${out.duplicatesRemoved} duplicate event(s) dropped by hash` : ''}. Order is hash-chain order, not arrival time.` });
    };
    return {
      state, msg, setMsg, otpSession, setOtpSession, auth,
      demoLogin: async (feRole) => {
        const acct = DEMO_LOGIN[feRole];
        const device_id = `demo-device-${feRole}`;
        try {
          const resp = await fetch('/api/auth/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: acct.email, password: 'Demo@1234', device_id }),
          });
          const body = await resp.json().catch(() => null);
          if (!resp.ok || !body?.token) throw new Error(body?.error || 'login failed');
          setAuth({ user: body.user, token: body.token, deviceId: body.device.device_id, secretHex: body.device.secret_hex, offline: false });
          setMsg({ kind: 'ok', text: `Signed in (server-verified): ${body.user.email} · ${body.user.role} @ ${body.user.facility_id} · device ${body.device.device_id}` });
        } catch {
          setAuth({ user: { user_id: acct.user_id, email: acct.email, role: SERVER_ROLE[feRole], facility_id: acct.facility_id, district_id: 'Chhattisgarh' },
            token: null, deviceId: device_id, secretHex: sha256Hex(`${acct.email}|${device_id}|offline-demo`), offline: true });
          setMsg({ kind: 'info', text: `API server unreachable — offline demo session for ${acct.email} (local fallback; run 'npm run server' for real JWT + provisioning).` });
        }
        setState(s => ({ ...s, role: feRole }));
      },
      loginWith: async (email, password) => {
        const resp = await fetch('/api/auth/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, device_id: `web-${Date.now().toString(36)}` }),
        }).catch(() => null);
        const body = resp ? await resp.json().catch(() => null) : null;
        if (!resp?.ok || !body?.token) { setMsg({ kind: 'err', text: `Sign-in failed: ${body?.error || 'API server unreachable (offline demo accounts use the 1-click buttons).'}` }); return false; }
        setAuth({ user: body.user, token: body.token, deviceId: body.device.device_id, secretHex: body.device.secret_hex, offline: false });
        const fe = Object.entries(SERVER_ROLE).find(([, v]) => v === body.user.role)?.[0];
        if (fe) setState(s => ({ ...s, role: fe }));
        setMsg({ kind: 'ok', text: `Signed in: ${body.user.email} · ${body.user.role} @ ${body.user.facility_id}` });
        return true;
      },
      signOut: () => { setAuth(null); setMsg({ kind: 'info', text: 'Signed out. Demo sign-in buttons remain available.' }); },
      setRole: r => setState(s => ({ ...s, role: r })),
      setOnline: v => { setState(s => ({ ...s, online: v })); setMsg({ kind: 'info', text: v ? 'You are ONLINE. Pending ledger events can now sync to the district server.' : 'You are OFFLINE (simulated disconnect). Collection, handoff and lab work continue locally; events queue as pending.' }); },
      resetDemo: () => { const s = D.seedState(); setState(s); setOtpSession(null); setMsg({ kind: 'ok', text: 'Demo data reset to the seeded chain (BC-00408…BC-00411).' }); },
      collect: (input) => run(() => {
        const out = D.createSpecimen(state, input, actor, role);
        setOtpSession(null);
        return out;
      }, out => `Specimen ${out.specimen.id} registered with permanent barcode ${out.specimen.id}. Print/affix the tamper-evident label, then issue the handoff OTP when the courier arrives.`),
      issueOtp: (id) => run(() => {
        const out = D.generateOtp(state, id, actor, role);
        setOtpSession({ specimenId: id, otp: out.otp });
        return out;
      }, out => `TOTP issued (valid ~60–90s incl. ±1 window for clock drift): ${out.otp}. Read it to the receiver verbally — no internet/SMS needed; their device recomputes the same HMAC code locally.`),
      acceptOtp: (id, otp) => run(() => D.acceptHandoff(state, id, otp, actor, role),
        '2-party handoff verified in the ledger. Custody transferred.'),
      recordTemp: (id, temp) => run(() => D.recordTemp(state, id, temp, actor, role),
        out => { const s = out.specimens.find(x => x.id === id); return s.excursion && !D.inTempRange(Number(temp)) ? `EXCURSION: ${temp}°C is outside 2–8°C. Specimen flagged — it can never be authorised from this state.` : `Temperature ${temp}°C recorded in the custody chain.`; }),
      enterResult: (id, text) => { const out = run(() => D.enterResult(state, id, text, actor, role),
        'Result locked. It is now edit-proof (hash-chained); only the Authorising Pathologist can release it.');
        if (auth?.token && state.online && out) void performSync(out.specimens ? out : out.state); return out; },
      authorise: (id, totpCode) => { pendingTotpRef.current = totpCode || null; const out = run(() => D.authorise(state, id, actor, role),
        'Report authorised. The patient can now verify it with barcode + patient code — and only this authorised version.');
        if (auth?.token && state.online && out) void performSync(out.specimens ? out : out.state); return out; },
      patientLookupRemote: async (specimenId, patientCode) => {
        try {
          const r = await fetch('/api/patient-lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ specimen_id: specimenId, patient_code: patientCode }) });
          if (r.status === 404) return { notFound: true };
          if (!r.ok) return null;
          return await r.json();
        } catch { return null; } // unreachable → caller falls back to D.patientLookup local gate
      },
      quarantine: (id, reason) => run(() => D.quarantine(state, id, actor, role, reason),
        'Specimen quarantined for recollection. The failure stays permanently in the ledger.'),
      sync: () => performSync(state),
      tamper: () => run(() => D.simulateTamper(state),
        'A past RESULT_LOCKED event was silently edited (auditor simulation). Run “Verify chain” — it must now FAIL at that sequence number.'),
      qcAccept: (id) => run(() => D.qcAccept(state, id, actor, role), 'QC accepted — specimen released to testing. Result entry is now unlocked for the Lab Technician.'),
      qcReject: (id, reason) => run(() => D.qcReject(state, id, reason, actor, role), `Specimen REJECTED at QC (${reason}). It is now structurally impossible to test, authorise or release it — the Supervising Clinician can order recollection.`),
      reportDelay: (id, data) => run(() => D.reportDelay(state, id, data, actor, role), 'Delay/breach reported to the chain. Note: location is context only — custody still relies on the next TOTP handoff.'),
      confirmPreSeal: (id, volume) => run(() => D.confirmPreSeal(state, id, volume, actor, role), 'Pre-seal check confirmed for the recollected specimen — it can now be handed off.'),
      orderRecollection: (id) => run(() => D.orderRecollection(state, id, actor, role), out => `Recollection ordered. New tube ${out.specimen.id} created (linked to ${out.supersededId}); the PHC collector must confirm its pre-seal volume/cold-pack check before dispatch.`),
      reassign: (id, data) => run(() => D.reassign(state, id, data, actor, role), 'Reassignment recorded in the ledger (supervisor). The specimen stays in the pipeline under its new lab/courier.'),
      reconcile: () => run(() => D.reconcile(state), out => out.removed ? `Reconciled: ${out.removed} duplicate event packet(s) dropped by hash; chain re-sequenced. No specimen data changed.` : 'No duplicates found — every event hash is unique.'),
      duplicatePacket: () => run(() => D.simulateDuplicate(state), 'A duplicate sync packet arrived (same event hash twice — e.g. courier and PHC both synced offline). Verify chain will fail until you Reconcile.'),
    };
  }, [state, msg, otpSession]);

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}
export const useStore = () => useContext(Ctx);
