import React, { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Logo } from './art.jsx';
import { useStore, demoModeFromClient } from '../lib/store.jsx';
import { useI18n, LangSwitcher, useDateFmt } from '../lib/i18n.jsx';
import * as D from '../lib/domain.js';
import { apiUrl, getApiBase, setApiBase } from '../lib/api.js';

const ROLE_TIERS = { collector:'Field', courier:'Field', labtech:'Verification', pathologist:'Verification', supervisor:'Oversight', auditor:'Oversight' };

/** Bottom demo drawer: production auth is the default; judges can still switch
 *  all six demo identities in one click. Never auto-logged-in. */
export function DemoDrawer({ label, enabled = true }) {
  const S = useStore();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!enabled) return null;
  return (
    <div className="demo-drawer" data-testid="demo-drawer">
      <button className="demo-drawer-toggle" data-testid="demo-drawer-toggle" aria-expanded={open}
        onClick={() => setOpen(v => !v)}>
        🎭 {label || t('auth.demo.title')} <span className="small muted">{t('auth.demo.seedOnly')}</span> {open ? '▼' : '▲'}
      </button>
      {open && (
        <div className="demo-drawer-body">
          {Object.entries(D.ROLES).map(([k, v]) => (
            <button key={k} className="role-btn" data-testid={`demo-login-${k}`}
              onClick={async () => { setOpen(false); await S.demoLogin(k); }}>
              {t(`demoRole.${k}`, null, v.label)}<span className={`tier-badge tier-${ROLE_TIERS[k].toLowerCase()}`}>{ROLE_TIERS[k]}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const emptyBootstrap = () => ({ name:'', phone:'', email:'', password:'', district_id:'Chhattisgarh', facility_id:'District Quality Cell' });
const emptyFacility = () => ({
  facility_name:'', district_block:'', head_name:'', phone:'', password:'',
});

export default function AuthScreen({ goHome, initialMode = 'staff' }) {
  const S = useStore();
  const { t } = useI18n();
  const fmt = useDateFmt();
  const [mode, setMode] = useState(initialMode); // staff | register | invite | patient
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [twoFa, setTwoFa] = useState('');
  const [busy, setBusy] = useState(false);
  const [apiUp, setApiUp] = useState(null);
  const [status, setStatus] = useState(null);
  const [serverUrl, setServerUrl] = useState(() => getApiBase());
  const isNative = Capacitor.isNativePlatform();

  const [inviteCode, setInviteCode] = useState('');
  const [invite, setInvite] = useState(null);
  const [inviteError, setInviteError] = useState('');
  const [invitePassword, setInvitePassword] = useState('');
  const [inviteConfirm, setInviteConfirm] = useState('');
  const [activated, setActivated] = useState(null);

  const [registerGoal, setRegisterGoal] = useState(null); // PHC | LAB
  const [regForm, setRegForm] = useState(emptyFacility);
  const [regBusy, setRegBusy] = useState(false);
  const [regError, setRegError] = useState('');
  const [regResult, setRegResult] = useState(null);
  const [codeCopied, setCodeCopied] = useState(false);

  const [bootForm, setBootForm] = useState(emptyBootstrap);
  const [bootBusy, setBootBusy] = useState(false);
  const [bootError, setBootError] = useState('');

  const [pv, setPv] = useState({ id:'BC-00408', code:'PAT-2214' });
  const [pvOut, setPvOut] = useState(null);
  const [pvBusy, setPvBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch(apiUrl('/api/health'), { signal: AbortSignal.timeout(1600) })
      .then(r => { if (alive) setApiUp(r.ok); })
      .catch(() => { if (alive) setApiUp(false); });
    fetch(apiUrl('/api/system/status'), { signal: AbortSignal.timeout(2000) })
      .then(r => r.ok ? r.json() : null)
      .then(body => { if (alive && body) setStatus(body); })
      .catch(() => { /* unknown → keep demo fallback */ });
    return () => { alive = false; };
  }, []);

  const apiPill = apiUp === null
    ? { cls:'COLLECTED', text:t('auth.api.checking') }
    : apiUp
      ? { cls:'AUTHORISED', text:t('auth.api.online') }
      : { cls:'REJECTED', text:t('auth.api.offline') };
  const demoMode = demoModeFromClient() || status?.demoMode === true;
  const autoApprove = status?.autoApproveFacilities === true;
  const showBootstrap = status?.initialized === false;
  // Avoid showing the same failure twice: inline form errors own the message.
  const showAuthMsg = S.msg && !(showBootstrap && bootError) && !(mode === 'register' && regError);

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
    else setInviteError(r.body?.error || t('auth.invite.lookupFailed', { status: r.status || t('auth.invite.network') }));
  };
  const onActivate = async e => {
    e.preventDefault();
    if (busy) return;
    if (invitePassword.length < 8) { setInviteError(t('auth.passwordMin8')); return; }
    if (invitePassword !== inviteConfirm) { setInviteError(t('auth.invite.passwordsDontMatch')); return; }
    setInviteError(''); setBusy(true);
    try {
      const r = await S.activateInvite({ code: inviteCode, password: invitePassword });
      if (r.ok) setActivated(r);
      else setInviteError(r.error || t('auth.invite.activationFailed'));
    } finally { setBusy(false); }
  };
  const onFacilityRegister = async e => {
    e.preventDefault();
    setRegError('');
    S.setMsg(null);
    if (!registerGoal) { setRegError(t('auth.register.chooseGoalFirst')); return; }
    if (regForm.password.length < 8) { setRegError(t('auth.passwordMin8')); return; }
    setRegBusy(true);
    try {
      const r = await S.registerFacility({
        facility_type: registerGoal,
        facility_name: regForm.facility_name,
        district_block: regForm.district_block,
        head_name: regForm.head_name,
        phone: regForm.phone,
        password: regForm.password,
      });
      if (!r.ok) { S.setMsg(null); setRegError(r.error || t('auth.register.failed')); return; }
      if (r.status === 202) {
        setRegResult({ kind:'PENDING_APPROVAL', requestId: r.body.request_id, facilityType: registerGoal, facilityCode: r.body.facility_code });
        setRegForm(emptyFacility());
      } else if (r.status === 201) {
        setRegResult({ kind:'APPROVED', facilityType: registerGoal, facilityCode: r.body.facility_code, auth: r.auth, user: r.body.user });
        setRegForm(emptyFacility());
      }
      setCodeCopied(false);
    } finally { setRegBusy(false); }
  };
  const copyFacilityCode = async (code) => {
    if (!code) return;
    try { await navigator.clipboard.writeText(code); setCodeCopied(true); setTimeout(() => setCodeCopied(false), 2000); }
    catch { setCodeCopied(false); }
  };
  const resetRegistration = () => {
    setRegisterGoal(null); setRegResult(null); setRegError(''); setRegForm(emptyFacility()); setCodeCopied(false);
  };
  const onBootstrap = async e => {
    e.preventDefault();
    setBootError('');
    S.setMsg(null);
    if (bootForm.password.length < 8) { setBootError(t('auth.passwordMin8')); return; }
    setBootBusy(true);
    try {
      const r = await S.bootstrapInstance(bootForm);
      if (!r.ok) { S.setMsg(null); setBootError(r.error || t('auth.bootstrap.failed')); }
    } finally { setBootBusy(false); }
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
      <header className="auth-topbar"><div className="inner">
        <button className="brand" style={{background:'none',border:'none',padding:0}} onClick={goHome}><Logo/> sample_setu</button>
        <span className={`status ${apiPill.cls}`} data-testid="auth-offline-pill">{apiPill.text}</span>
        {(isNative || apiUp === false) && (
          <details className="server-url-box" data-testid="server-url-box" style={{marginLeft:'auto'}}>
            <summary className="small">Server URL</summary>
            <div style={{display:'flex',gap:6,alignItems:'center',marginTop:6,flexWrap:'wrap'}}>
              <input data-testid="server-url-input" value={serverUrl} onChange={e => setServerUrl(e.target.value)}
                placeholder="http://192.168.1.10:8787" style={{minWidth:220}} />
              <button type="button" className="btn btn-outline btn-sm" data-testid="server-url-save"
                onClick={() => { setApiBase(serverUrl); window.location.reload(); }}>Save &amp; retry</button>
            </div>
            <span className="small muted">Point a physical Android phone at the LAN/HTTPS API origin. Web mode stays relative.</span>
          </details>
        )}
        <LangSwitcher />
        <button className="btn btn-outline btn-sm" onClick={goHome}>{t('auth.backHome')}</button>
      </div></header>

      <main className="auth-main auth-main-centered">
        <section className="auth-panel panel">
          {showBootstrap ? (
            <div data-testid="bootstrap-panel">
              <h2>{t('auth.bootstrap.title')}</h2>
              <p className="small muted">{t('auth.bootstrap.sub')}</p>
              {showAuthMsg && <div className={`msg ${S.msg.kind}`} data-testid="auth-msg">{S.msg.text}</div>}
              {bootError && <div className="msg err" data-testid="bootstrap-error">{bootError}</div>}
              <form onSubmit={onBootstrap}>
                <label className="field"><span>{t('auth.field.fullName')}</span>
                  <input data-testid="bootstrap-name" value={bootForm.name} onChange={e => setBootForm({ ...bootForm, name:e.target.value })} required /></label>
                <label className="field"><span>{t('auth.field.phone')}</span>
                  <input data-testid="bootstrap-phone" inputMode="tel" value={bootForm.phone} onChange={e => setBootForm({ ...bootForm, phone:e.target.value })} placeholder="+91 98765 43210" required /></label>
                <label className="field"><span>{t('auth.field.email')}</span>
                  <input data-testid="bootstrap-email" type="email" value={bootForm.email} onChange={e => setBootForm({ ...bootForm, email:e.target.value })} required /></label>
                <label className="field"><span>{t('auth.field.passwordMin8')}</span>
                  <input data-testid="bootstrap-password" type="password" value={bootForm.password} onChange={e => setBootForm({ ...bootForm, password:e.target.value })} required /></label>
                <div className="intake-grid">
                  <label className="field"><span>{t('auth.field.district')}</span>
                    <input data-testid="bootstrap-district" value={bootForm.district_id} onChange={e => setBootForm({ ...bootForm, district_id:e.target.value })} required /></label>
                  <label className="field"><span>{t('auth.bootstrap.adminFacility')}</span>
                    <input data-testid="bootstrap-facility" value={bootForm.facility_id} onChange={e => setBootForm({ ...bootForm, facility_id:e.target.value })} required /></label>
                </div>
                <button className="btn btn-teal" type="submit" data-testid="bootstrap-submit" disabled={bootBusy}>{bootBusy ? t('auth.bootstrap.busy') : t('auth.bootstrap.submit')}</button>
              </form>
            </div>
          ) : (
            <>
              <div className="tabs auth-modes" role="tablist" aria-label={t('auth.tabs.aria')}>
                <button className={`tab${mode==='staff'?' active':''}`} data-testid="auth-mode-staff" role="tab" aria-selected={mode==='staff'}
                  onClick={() => { setMode('staff'); setInviteError(''); setRegError(''); }}>{t('auth.tabs.signIn')}</button>
                <button className={`tab${(mode==='register'||mode==='invite')?' active':''}`} data-testid="auth-mode-register" role="tab" aria-selected={mode==='register'||mode==='invite'}
                  onClick={() => { setMode('register'); setInviteError(''); }}>{t('auth.register.tab')}</button>
                <button className={`tab${mode==='patient'?' active':''}`} data-testid="auth-mode-patient" role="tab" aria-selected={mode==='patient'}
                  onClick={() => { setMode('patient'); setPvOut(null); }}>{t('landing.track.title')}</button>
              </div>

              {showAuthMsg && <div className={`msg ${S.msg.kind}`} data-testid="auth-msg">{S.msg.text}</div>}

              {mode === 'staff' && (
                <div data-testid="auth-staff-panel">
                  <h2>{t('auth.staff.title')}</h2>
                  <p className="small muted">{t('auth.staff.sub')}</p>
                  {!S.pendingAuth ? (
                    <form onSubmit={onStaffLogin}>
                      <label className="field"><span>{t('auth.staff.identifier')}</span>
                        <input data-testid="auth-identifier" autoComplete="username" value={identifier}
                          onChange={e => setIdentifier(e.target.value)} placeholder="+91 98765 43210 or name@facility.in" required /></label>
                      <label className="field"><span>{t('auth.staff.password')}</span>
                        <input data-testid="auth-password" type="password" autoComplete="current-password" value={password}
                          onChange={e => setPassword(e.target.value)} required /></label>
                      <button className="btn btn-teal" type="submit" data-testid="auth-login-btn" disabled={busy}>{busy ? t('common.checking') : t('auth.staff.submit')}</button>
                      {apiUp === false && <p className="small muted" style={{marginTop:10}}>{demoMode ? t('auth.staff.offlineDemo') : t('auth.staff.offlineProd')}</p>}
                    </form>
                  ) : (
                    <form onSubmit={onStepUp}>
                      <div className="msg info" style={{marginTop:0}}>
                        {t('auth.staff.stepUpPrefix')} <strong>{S.pendingAuth.user?.email}</strong>. {t('auth.staff.stepUpSuffix')}
                      </div>
                      <label className="field"><span>{t('auth.staff.totp')}</span>
                        <input data-testid="auth-2fa-input" inputMode="numeric" value={twoFa}
                          onChange={e => setTwoFa(e.target.value)} placeholder="e.g. 482915" required /></label>
                      <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                        <button className="btn btn-teal" type="submit" data-testid="auth-2fa-verify" disabled={busy}>{busy ? t('auth.staff.verifying') : t('auth.staff.verifyAndEnter')}</button>
                        <button className="btn btn-outline" type="button" onClick={() => { S.cancelStepUp(); setTwoFa(''); }}>{t('common.cancel')}</button>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {mode === 'register' && (
                <div data-testid="auth-register-panel">
                  <h2>{t('auth.register.title')}</h2>
                  <p className="small muted">{autoApprove ? t('auth.register.autoApprove') : t('auth.register.reviewed')}</p>
                  {regError && <div className="msg err" data-testid="register-error">{regError}</div>}
                  {regResult ? (
                    <div data-testid="register-result">
                      {regResult.kind === 'PENDING_APPROVAL' ? (
                        <>
                          <div className="msg info" data-testid="register-pending">
                            <strong>{t('auth.register.pendingSubmitted', { requestId: regResult.requestId })}</strong>
                            <div className="small" style={{marginTop:6}}>{regResult.facilityType === 'PHC' ? t('auth.register.phcName') : t('auth.register.labName')} · {t('auth.register.signInAfterApproval')}</div>
                          </div>
                          {regResult.facilityCode && (
                            <div className="facility-code-card" data-testid="facility-code-result">
                              <span>{t('auth.facilityCode')}</span>
                              <strong className="hash-mono" data-testid="assigned-facility-code">{regResult.facilityCode}</strong>
                              <button className="btn btn-outline btn-sm" type="button" data-testid="copy-facility-code"
                                onClick={() => copyFacilityCode(regResult.facilityCode)}>
                                {codeCopied ? t('common.copied') : t('auth.register.copyCode')}
                              </button>
                            </div>
                          )}
                          <button className="btn btn-outline" type="button" style={{marginTop:12}} onClick={resetRegistration}>{t('auth.register.another')}</button>
                        </>
                      ) : (
                        <div className="msg ok" data-testid="register-approved">✓ {t('auth.register.approvedCreated')}</div>
                      )}
                    </div>
                  ) : !registerGoal ? (
                    <div className="register-cards">
                      <button className="register-card" type="button" data-testid="register-card-phc" onClick={() => setRegisterGoal('PHC')}>
                        <span className="register-card-icon">🏥</span>
                        <strong>{t('auth.register.asPhc')}</strong>
                        <span className="small muted">{t('auth.register.asPhcSub')}</span>
                      </button>
                      <button className="register-card" type="button" data-testid="register-card-lab" onClick={() => setRegisterGoal('LAB')}>
                        <span className="register-card-icon">🧪</span>
                        <strong>{t('auth.register.asLab')}</strong>
                        <span className="small muted">{t('auth.register.asLabSub')}</span>
                      </button>
                      <button className="link-button" type="button" data-testid="auth-mode-invite"
                        onClick={() => { setMode('invite'); setInviteError(''); }}>
                        {t('auth.register.haveInvite')}
                      </button>
                    </div>
                  ) : (
                    <form onSubmit={onFacilityRegister} data-testid="register-form">
                      <div className="msg info" style={{marginTop:0}}>
                        {t('auth.register.registeringPrefix')} <strong>{registerGoal === 'PHC' ? t('auth.register.phcName') : t('auth.register.labName')}</strong>. {t('auth.register.becomesRole', { role: registerGoal === 'PHC' ? 'PHC_STAFF' : 'LAB_TECH' })} {t('auth.register.afterApproval')}
                      </div>
                      <label className="field"><span>{t('auth.register.facilityName')}</span>
                        <input data-testid="reg-facility-name" value={regForm.facility_name} onChange={e => setRegForm({ ...regForm, facility_name:e.target.value })} placeholder="e.g. Kusumpur PHC" required /></label>
                      <label className="field"><span>{t('auth.register.districtBlock')}</span>
                        <input data-testid="reg-district-block" value={regForm.district_block} onChange={e => setRegForm({ ...regForm, district_block:e.target.value })} placeholder="e.g. Bastar / Dharampur" required /></label>
                      <label className="field"><span>{t('auth.register.headName')}</span>
                        <input data-testid="reg-head-name" value={regForm.head_name} onChange={e => setRegForm({ ...regForm, head_name:e.target.value })} placeholder="e.g. Sunita Devi" required /></label>
                      <label className="field"><span>{t('auth.field.phone')}</span>
                        <input data-testid="reg-phone" inputMode="tel" value={regForm.phone} onChange={e => setRegForm({ ...regForm, phone:e.target.value })} placeholder="+91 98765 43210" required /></label>
                      <label className="field"><span>{t('auth.field.passwordMin8')}</span>
                        <input data-testid="reg-password" type="password" value={regForm.password} onChange={e => setRegForm({ ...regForm, password:e.target.value })} required /></label>
                      <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                        <button className="btn btn-teal" type="submit" data-testid="register-submit" disabled={regBusy}>{regBusy ? t('auth.register.submitting') : t('auth.register.submit')}</button>
                        <button className="btn btn-outline" type="button" onClick={() => setRegisterGoal(null)}>{t('common.back')}</button>
                      </div>
                      <button className="link-button" type="button" data-testid="auth-mode-invite-form" style={{marginTop:12}}
                        onClick={() => { setMode('invite'); setInviteError(''); }}>
                        {t('auth.register.haveInvite')}
                      </button>
                    </form>
                  )}
                </div>
              )}

              {mode === 'invite' && (
                <div data-testid="auth-invite-panel">
                  <h2>{t('auth.invite.title')}</h2>
                  <p className="small muted">{t('auth.invite.sub')}</p>
                  {!activated ? (
                    <>
                      <form onSubmit={onLookupInvite} className="inline-form">
                        <label className="field" style={{flex:1}}><span>{t('auth.invite.codeLabel')}</span>
                          <input data-testid="auth-invite-code" value={inviteCode}
                            onChange={e => { setInviteCode(e.target.value.toUpperCase()); setInvite(null); setInviteError(''); }}
                            placeholder="e.g. K7P2M9QX" required /></label>
                        <button className="btn btn-outline" type="submit" data-testid="auth-invite-lookup">{t('auth.invite.check')}</button>
                      </form>
                      {inviteError && <div className="msg err" data-testid="auth-invite-error">{inviteError}</div>}
                      {invite && (
                        <>
                          <div className="invite-locked" data-testid="invite-locked-card">
                            <div><span className="small muted">{t('auth.invite.name')}</span><strong>{invite.name}</strong></div>
                            <div><span className="small muted">{t('auth.invite.role')}</span><strong>{t(`roles.${invite.role}`, null, invite.role)}</strong></div>
                            <div><span className="small muted">{t('auth.invite.facility')}</span><strong>{invite.facility_id}</strong></div>
                            <span className="status AUTHORISED">{t('auth.invite.lockedByAdmin')}</span>
                          </div>
                          <form onSubmit={onActivate} style={{marginTop:14}}>
                            <label className="field"><span>{t('auth.invite.setPassword')}</span>
                              <input data-testid="auth-activate-password" type="password" value={invitePassword}
                                onChange={e => setInvitePassword(e.target.value)} required /></label>
                            <label className="field"><span>{t('auth.invite.confirmPassword')}</span>
                              <input data-testid="auth-activate-confirm" type="password" value={inviteConfirm}
                                onChange={e => setInviteConfirm(e.target.value)} required /></label>
                            <button className="btn btn-teal" type="submit" data-testid="auth-activate-btn" disabled={busy}>
                              {busy ? t('auth.invite.activating') : t('auth.invite.activate')}
                            </button>
                            <p className="small muted" style={{marginTop:8}}>{t('auth.invite.deviceNote')}</p>
                          </form>
                        </>
                      )}
                      <button className="link-button" type="button" style={{marginTop:12}} onClick={() => setMode('register')}>{t('auth.invite.backToRegister')}</button>
                    </>
                  ) : (
                    <div data-testid="auth-activated-panel">
                      <div className="msg ok" style={{marginTop:0}}>✓ {t('auth.invite.activatedFor', { email: activated.user.email, role: t(`roles.${activated.user.role}`, null, activated.user.role), facility: activated.user.facility_id })}.</div>
                      {activated.totpSetupSecret && (
                        <div className="invite-locked" data-testid="totp-setup-card">
                          <div><span className="small muted">{t('auth.invite.totpSetup')}</span>
                            <code className="hash-mono" data-testid="totp-setup-secret" style={{overflowWrap:'anywhere'}}>{activated.totpSetupSecret}</code></div>
                          <span className="small muted">{t('auth.invite.totpShownOnce')}</span>
                        </div>
                      )}
                      <button className="btn btn-teal" style={{marginTop:14}} data-testid="auth-enter-dashboard"
                        onClick={() => S.completeLogin(activated.auth)}>{t('auth.invite.enterDashboard')}</button>
                    </div>
                  )}
                </div>
              )}

              {mode === 'patient' && (
                <div data-testid="auth-patient-panel">
                  <h2>{t('landing.track.title')}</h2>
                  <p className="small muted">{t('auth.patient.sub')}</p>
                  <form onSubmit={onPatientLookup}>
                    <label className="field"><span>{t('auth.patient.barcode')}</span>
                      <input data-testid="auth-patient-barcode" value={pv.id} onChange={e => setPv({ ...pv, id:e.target.value })} placeholder="BC-00408" required /></label>
                    <label className="field"><span>{t('auth.patient.code')}</span>
                      <input data-testid="auth-patient-code" value={pv.code} onChange={e => setPv({ ...pv, code:e.target.value })} placeholder="PAT-2214" required /></label>
                    <button className="btn btn-teal" type="submit" data-testid="auth-patient-verify" disabled={pvBusy}>{pvBusy ? t('common.checking') : t('auth.patient.verify')}</button>
                  </form>
                  <div style={{marginTop:14}} data-testid="auth-patient-result">
                    {!pvOut && <p className="small muted">{t('auth.patient.tryHint')}</p>}
                    {pvOut && !pvOut.found && <div className="msg err">{pvOut.reason}</div>}
                    {pvOut && pvOut.found && !pvOut.authorised && <div className="msg info">
                      <strong>{t('landing.track.noReportExists')}</strong> {pvOut.reason}
                      {pvRecollection && <div style={{marginTop:6}}><strong>{t('auth.patient.activeRecollection')}</strong> {t('auth.patient.newTube')} <span className="hash-mono">{pvRecollection.id}</span> · {t(`status.${pvRecollection.status}`, null, pvRecollection.status.replace(/_/g,' '))}.</div>}
                    </div>}
                    {pvOut && pvOut.authorised && <div>
                      <div className="msg ok" style={{marginTop:0}}>✓ {t('landing.track.authorisedFor', { id: pvOut.specimen.id })}.</div>
                      <p><strong>{pvOut.specimen.testType}</strong> · {pvOut.specimen.phc}</p>
                      <p style={{fontSize:17}}>{pvOut.report?.result_text ?? pvOut.specimen.result}</p>
                      <p className="small muted">{t('landing.track.authorisedBy', { by: pvOut.specimen.authorisedBy || pvOut.report?.authorised_by })} · {pvOut.specimen.authorisedAt ? fmt(pvOut.specimen.authorisedAt) : fmt(pvOut.report?.authorised_at)}</p>
                    </div>}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </main>

      {regResult?.kind === 'APPROVED' && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={t('auth.created.aria')}
          data-testid="facility-created-modal">
          <div className="modal-card facility-created-card">
            <span className="pill">{t('auth.created.pill')}</span>
            <h2>{t('auth.created.title')}</h2>
            <p className="small muted">{t('auth.created.sub')}</p>
            <div className="facility-created-rows">
              <div><span>{t('auth.created.facility')}</span><strong>{regResult.user?.facility_id || '—'}</strong></div>
              <div><span>{t('auth.invite.role')}</span><strong>{regResult.user?.role || (registerGoal === 'LAB' ? 'LAB_TECH' : 'PHC_STAFF')}</strong></div>
            </div>
            <div className="facility-code-card" data-testid="facility-code-result">
              <span>{t('auth.facilityCode')}</span>
              <strong className="hash-mono" data-testid="assigned-facility-code">{regResult.facilityCode || '—'}</strong>
              <button className="btn btn-outline btn-sm" type="button" data-testid="copy-facility-code"
                onClick={() => copyFacilityCode(regResult.facilityCode)}>
                {codeCopied ? t('common.copied') : t('auth.register.copyCode')}
              </button>
            </div>
            <div className="facility-created-actions">
              <button className="btn btn-teal" type="button" data-testid="register-enter-dashboard"
                disabled={!regResult.auth} onClick={() => S.completeLogin(regResult.auth)}>
                {t('auth.created.goToDashboard')}
              </button>
            </div>
          </div>
        </div>
      )}
      <DemoDrawer enabled={demoMode} />
    </div>
  );
}
