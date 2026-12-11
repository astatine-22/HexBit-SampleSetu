import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import * as D from './domain.js';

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
    return {
      state, msg, setMsg, otpSession, setOtpSession,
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
      enterResult: (id, text) => run(() => D.enterResult(state, id, text, actor, role),
        'Result locked. It is now edit-proof (hash-chained); only the Authorising Pathologist can release it.'),
      authorise: (id) => run(() => D.authorise(state, id, actor, role),
        'Report authorised. The patient can now verify it with barcode + patient code — and only this authorised version.'),
      quarantine: (id, reason) => run(() => D.quarantine(state, id, actor, role, reason),
        'Specimen quarantined for recollection. The failure stays permanently in the ledger.'),
      sync: () => run(() => D.syncNow(state), out => `${out.synced} pending event(s) synced${out.duplicatesRemoved ? `, ${out.duplicatesRemoved} duplicate event(s) dropped by hash during reconciliation` : ''}. Order is hash-chain order, not arrival time.`),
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
