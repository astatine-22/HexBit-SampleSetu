import React, { useEffect, useState } from 'react';
import { Logo, IconCheck, IconWifiOff } from './art.jsx';
import { useStore } from '../lib/store.jsx';
import * as D from '../lib/domain.js';

const ROLE_TIERS = { collector:'Field', courier:'Field', labtech:'Verification', pathologist:'Verification', supervisor:'Oversight', auditor:'Oversight' };
const ROLE_LABELS = {
  PHC_STAFF: 'PHC Nurse / Collection Staff',
  COURIER: 'Courier',
  LAB_TECH: 'Lab Technician',
  PATHOLOGIST: 'Authorising Pathologist',
  SUPERVISOR_MO: 'Supervising Clinician / MO',
  DISTRICT_ADMIN: 'District Admin / Auditor',
};
const fmt = ts => ts ? new Date(ts).toLocaleString(undefined, { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' }) : '—';

/** Bottom demo drawer: production auth is the default; judges can still switch
 *  all six demo identities in one click. Demo accounts are seeded, never public signup. */
export function DemoDrawer({ label = 'Demo Mode: Switch Role' }) {
  const S = useStore();
  const [open, setOpen] = useState(false);
  return (
    <div className="demo-drawer" data-testid="demo-drawer">
      <button className="demo-drawer-toggle" data-testid="demo-drawer-toggle" aria-expanded={open}
        onClick={() => setOpen(v => !v)}>
        🎭 {label} <span className="small muted">(seeded demo accounts only)</span> {open ? '▼' : '▲'}
      </button>
      {open && (
        <div className="demo-drawer-body">
          {Object.entries(D.ROLES).map(([k, v]) => (
            <button key={k} className="role-btn" data-testid={`demo-login-${k}`}
              onClick={async () => { setOpen(false); await S.demoLogin(k); }}>
              {v.label}<span className={`tier-badge tier-${ROLE_TIERS[k].toLowerCase()}`}>{ROLE_TIERS[k]}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function AuthScreen({ goHome }) {
  const S = useStore();
  const [mode, setMode] = useState('staff');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [twoFa, setTwoFa] = useState('');
  const [busy, setBusy] = useState(false);
  const [apiUp, setApiUp] = useState(null);

  const [inviteCode, setInviteCode] = useState('');
  const [invite, setInvite] = useState(null);
  const [inviteError, setInviteError] = useState('');
  const [invitePassword, setInvitePassword] = useState('');
  const [inviteConfirm, setInviteConfirm] = useState('');
  const [activated, setActivated] = useState(null);

  const [pv, setPv] = useState({ id:'BC-00408', code:'PAT-2214' });
  const [pvOut, setPvOut] = useState(null);
  const [pvBusy, setPvBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch('/api/health', { signal: AbortSignal.timeout(1600) })
      .then(r => { if (alive) setApiUp(r.ok); })
      .catch(() => { if (alive) setApiUp(false); });
    return () => { alive = false; };
  }, []);

  const apiPill = apiUp === null
    ? { cls:'COLLECTED', text:'Checking API…' }
    : apiUp
      ? { cls:'AUTHORISED', text:'Online · API ready' }
      : { cls:'REJECTED', text:'Offline · demo fallback' };

  const onStaffLogin = async e => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try { await S.loginWith(identifier, password); }
    finally { setBusy(false); }
  };
  const onStepUp = async e => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try { await S.verifyStepUp(twoFa); setTwoFa(''); }
    finally { setBusy(false); }
  };
  const onLookupInvite = async e => {
    e.preventDefault();
    setInviteError(''); setInvite(null); setActivated(null);
    const r = await S.lookupInvite(inviteCode);
    if (r.status === 200) setInvite(r.body);
    else setInviteError(r.body?.error || `Invite check failed (${r.status || 'network'})`);
  };
  const onActivate = async e => {
    e.preventDefault();
    if (busy) return;
    if (invitePassword.length < 8) { setInviteError('Password must be at least 8 characters.'); return; }
    if (invitePassword !== inviteConfirm) { setInviteError('Passwords do not match.'); return; }
    setInviteError(''); setBusy(true);
    try {
      const r = await S.activateInvite({ code: inviteCode, password: invitePassword });
      if (r.ok) setActivated(r);
      else setInviteError(r.error || 'Activation failed.');
    } finally { setBusy(false); }
  };
  const onPatientLookup = async e => {
    e.preventDefault();
    setPvBusy(true);
    try {
      const local = D.patientLookup(S.state, pv.id, pv.code);
      const remote = await S.patientLookupRemote(pv.id, pv.code);
      if (remote && !remote.notFound) {
        setPvOut({ found: true, authorised: remote.released, specimen: local.specimen || { id: remote.specimen_id }, reason: remote.message, report: remote.report });
      } else setPvOut(local);
    } finally { setPvBusy(false); }
  };

  const pvRecollection = pvOut?.found && !pvOut.authorised && pvOut.specimen?.id
    ? S.state.specimens.find(s => s.recollectionOf === pvOut.specimen.id) : null;

  return (
    <div className="auth-screen" data-testid="auth-screen">
      <header className="site-header"><div className="inner">
        <button className="brand" style={{background:'none',border:'none',padding:0}} onClick={goHome}><Logo/> sample_setu</button>
        <span className="pill" style={{textTransform:'none',letterSpacing:0}}>Rural India · PHC → External Lab → Patient</span>
        <span className={`status ${apiPill.cls}`} data-testid="auth-offline-pill" style={{marginLeft:'auto'}}>{apiPill.text}</span>
        <button className="btn btn-outline btn-sm" onClick={goHome}>← Back to site</button>
      </div></header>

      <main className="auth-main">
        <section className="auth-hero">
          <span className="pill">India DPDP Act · pseudonymised PAT-xxxx</span>
          <h1>Accurate results in 24–48 hours.</h1>
          <p>One unbroken sample journey from the PHC to an external lab and back to the patient. Offline custody, a 2–8°C arrival check, and a report the patient can verify — instead of a 15-day wait and a paper register.</p>
          <ul className="auth-points">
            <li><IconCheck size={18}/> PHC collects, seals and dispatches with an offline QR + TOTP handoff.</li>
            <li><IconCheck size={18}/> External lab receives, QC-accepts or hard-rejects, then locks the result.</li>
            <li><IconCheck size={18}/> Pathologist 2FA authorises; the patient tracks the barcode for a valid report or an active recollection.</li>
          </ul>
          <p className="small muted"><IconWifiOff size={15}/> Works offline at the PHC. Roles and facilities are admin-provisioned — there is no public signup.</p>
        </section>

        <section className="auth-panel panel">
          <div className="tabs auth-modes">
            <button className={`tab${mode==='staff'?' active':''}`} data-testid="auth-mode-staff" onClick={() => { setMode('staff'); setInviteError(''); }}>Staff Login</button>
            <button className={`tab${mode==='invite'?' active':''}`} data-testid="auth-mode-invite" onClick={() => { setMode('invite'); setInviteError(''); }}>Activate Invite</button>
            <button className={`tab${mode==='patient'?' active':''}`} data-testid="auth-mode-patient" onClick={() => { setMode('patient'); setPvOut(null); }}>Track My Sample</button>
          </div>

          {S.msg && <div className={`msg ${S.msg.kind}`} data-testid="auth-msg">{S.msg.text}</div>}

          {mode === 'staff' && (
            <div data-testid="auth-staff-panel">
              <h2>Staff login</h2>
              <p className="small muted">Phone or email + password. Pathologists complete a 6-digit TOTP step-up.</p>
              {!S.pendingAuth ? (
                <form onSubmit={onStaffLogin}>
                  <label className="field"><span>Phone or email</span>
                    <input data-testid="auth-identifier" autoComplete="username" value={identifier}
                      onChange={e => setIdentifier(e.target.value)} placeholder="+91 98765 43210 or name@facility.in" required /></label>
                  <label className="field"><span>Password</span>
                    <input data-testid="auth-password" type="password" autoComplete="current-password" value={password}
                      onChange={e => setPassword(e.target.value)} required /></label>
                  <button className="btn btn-teal" type="submit" data-testid="auth-login-btn" disabled={busy}>{busy ? 'Checking…' : 'Sign in securely'}</button>
                  {apiUp === false && <p className="small muted" style={{marginTop:10}}>API offline — use <strong>Demo Mode</strong> below to explore the full journey.</p>}
                </form>
              ) : (
                <form onSubmit={onStepUp}>
                  <div className="msg info" style={{marginTop:0}}>
                    Password verified for <strong>{S.pendingAuth.user?.email}</strong>. Enter the current 6-digit code from your authenticator app.
                  </div>
                  <label className="field"><span>6-digit TOTP</span>
                    <input data-testid="auth-2fa-input" inputMode="numeric" value={twoFa}
                      onChange={e => setTwoFa(e.target.value)} placeholder="e.g. 482915" required /></label>
                  <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                    <button className="btn btn-teal" type="submit" data-testid="auth-2fa-verify" disabled={busy}>{busy ? 'Verifying…' : 'Verify & enter'}</button>
                    <button className="btn btn-outline" type="button" onClick={() => { S.cancelStepUp(); setTwoFa(''); }}>Cancel</button>
                  </div>
                </form>
              )}
            </div>
          )}

          {mode === 'invite' && (
            <div data-testid="auth-invite-panel">
              <h2>Activate staff invite</h2>
              <p className="small muted">Invite-only. Your role and facility are locked by the district admin; this code is single-use and expires in 48 hours.</p>
              {!activated ? (
                <>
                  <form onSubmit={onLookupInvite} className="inline-form">
                    <label className="field" style={{flex:1}}><span>8-character invite code</span>
                      <input data-testid="auth-invite-code" value={inviteCode}
                        onChange={e => { setInviteCode(e.target.value.toUpperCase()); setInvite(null); setInviteError(''); }}
                        placeholder="e.g. K7P2M9QX" required /></label>
                    <button className="btn btn-outline" type="submit" data-testid="auth-invite-lookup">Check invite</button>
                  </form>
                  {inviteError && <div className="msg err" data-testid="auth-invite-error">{inviteError}</div>}
                  {invite && (
                    <>
                      <div className="invite-locked" data-testid="invite-locked-card">
                        <div><span className="small muted">Name</span><strong>{invite.name}</strong></div>
                        <div><span className="small muted">Role</span><strong>{ROLE_LABELS[invite.role] || invite.role}</strong></div>
                        <div><span className="small muted">Facility</span><strong>{invite.facility_id}</strong></div>
                        <span className="status AUTHORISED">Locked by admin</span>
                      </div>
                      <form onSubmit={onActivate} style={{marginTop:14}}>
                        <label className="field"><span>Set a password (minimum 8 characters)</span>
                          <input data-testid="auth-activate-password" type="password" value={invitePassword}
                            onChange={e => setInvitePassword(e.target.value)} required /></label>
                        <label className="field"><span>Confirm password</span>
                          <input data-testid="auth-activate-confirm" type="password" value={inviteConfirm}
                            onChange={e => setInviteConfirm(e.target.value)} required /></label>
                        <button className="btn btn-teal" type="submit" data-testid="auth-activate-btn" disabled={busy}>
                          {busy ? 'Activating…' : 'Activate & bind this device'}
                        </button>
                        <p className="small muted" style={{marginTop:8}}>This browser receives a per-device key. A lost device can be revoked by the district admin.</p>
                      </form>
                    </>
                  )}
                </>
              ) : (
                <div data-testid="auth-activated-panel">
                  <div className="msg ok" style={{marginTop:0}}>✓ Account activated for <strong>{activated.user.email}</strong> · {ROLE_LABELS[activated.user.role] || activated.user.role} @ {activated.user.facility_id}.</div>
                  {activated.totpSetupSecret && (
                    <div className="invite-locked" data-testid="totp-setup-card">
                      <div><span className="small muted">Pathologist 2FA setup secret</span>
                        <code className="hash-mono" data-testid="totp-setup-secret" style={{overflowWrap:'anywhere'}}>{activated.totpSetupSecret}</code></div>
                      <span className="small muted">Add this secret to an authenticator app now. It is shown once and never again.</span>
                    </div>
                  )}
                  <button className="btn btn-teal" style={{marginTop:14}} data-testid="auth-enter-dashboard"
                    onClick={() => S.completeLogin(activated.auth)}>Enter Dashboard →</button>
                </div>
              )}
            </div>
          )}

          {mode === 'patient' && (
            <div data-testid="auth-patient-panel">
              <h2>Track My Sample</h2>
              <p className="small muted">Public lookup — no login. Enter the barcode on the tube and the patient code on your token. A report is shown only after pathologist authorisation.</p>
              <form onSubmit={onPatientLookup}>
                <label className="field"><span>Specimen barcode (BC-xxxx)</span>
                  <input data-testid="auth-patient-barcode" value={pv.id} onChange={e => setPv({ ...pv, id:e.target.value })} placeholder="BC-00408" required /></label>
                <label className="field"><span>Patient code (PAT-xxxx)</span>
                  <input data-testid="auth-patient-code" value={pv.code} onChange={e => setPv({ ...pv, code:e.target.value })} placeholder="PAT-2214" required /></label>
                <button className="btn btn-teal" type="submit" data-testid="auth-patient-verify" disabled={pvBusy}>{pvBusy ? 'Checking…' : 'Verify my report'}</button>
              </form>
              <div style={{marginTop:14}} data-testid="auth-patient-result">
                {!pvOut && <p className="small muted">Try BC-00408 / PAT-2214 (authorised) or BC-00409 / PAT-1987 (still in transit).</p>}
                {pvOut && !pvOut.found && <div className="msg err">{pvOut.reason}</div>}
                {pvOut && pvOut.found && !pvOut.authorised && <div className="msg info">
                  <strong>No authorised report exists.</strong> {pvOut.reason}
                  {pvRecollection && <div style={{marginTop:6}}><strong>Active recollection:</strong> new tube <span className="hash-mono">{pvRecollection.id}</span> · {pvRecollection.status.replace(/_/g,' ')}.</div>}
                </div>}
                {pvOut && pvOut.authorised && <div>
                  <div className="msg ok" style={{marginTop:0}}>✓ Authorised report found for {pvOut.specimen.id}.</div>
                  <p><strong>{pvOut.specimen.testType}</strong> · {pvOut.specimen.phc}</p>
                  <p style={{fontSize:17}}>{pvOut.report?.result_text ?? pvOut.specimen.result}</p>
                  <p className="small muted">Authorised by {pvOut.specimen.authorisedBy || pvOut.report?.authorised_by} · {pvOut.specimen.authorisedAt ? fmt(pvOut.specimen.authorisedAt) : fmt(pvOut.report?.authorised_at)}</p>
                </div>}
              </div>
            </div>
          )}
        </section>
      </main>

      <DemoDrawer />
    </div>
  );
}
