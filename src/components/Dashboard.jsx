import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Logo, RealBarcode, RealQR, IconWifiOff, IconThermo } from './art.jsx';
import { qrPayloadFor, nextHandoffStage, assessQrPayload } from '../lib/codes.js';
import { ScannerModal, PrintLabelModal, JudgeGuide } from './tools.jsx';
import { DemoDrawer } from './AuthScreen.jsx';
import { useStore } from '../lib/store.jsx';
import * as D from '../lib/domain.js';
import { shortHash } from '../lib/sha256.js';

const ROLE_LABELS = {
  PHC_STAFF: 'PHC Nurse / Collection Staff',
  COURIER: 'Courier',
  LAB_TECH: 'Lab Technician',
  PATHOLOGIST: 'Authorising Pathologist',
  SUPERVISOR_MO: 'Supervising Clinician / MO',
  DISTRICT_ADMIN: 'District Admin / Auditor',
};
const qrFor = (spec, ledger, signKey = null) => qrPayloadFor({ id: spec.id, patCode: spec.patCode, stage: nextHandoffStage(spec), counter: spec.pendingOtpCounter ?? D.totpCounter(), prevHash: ledger.length ? ledger[ledger.length-1].hash : D.GENESIS, signKey });
const fmt = ts => new Date(ts).toLocaleString(undefined, { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' });
const BLOOD_GROUPS = ['Unknown', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const emptyPatientForm = () => ({
  name:'', age:'', dob:'', sex:'', phone:'', familyPhone:'', useFamilyPhone:false,
  village:'', bloodGroup:'Unknown', abhaId:'', consent:false,
});
const last4 = v => String(v || '').replace(/\D/g, '').slice(-4);
const patientMeta = p => {
  if (!p) return '';
  const bits = [];
  if (p.age || p.sex) bits.push(`${p.age || '—'}${p.sex || ''}`);
  if (p.village) bits.push(p.village);
  const phone4 = last4(p.phone);
  bits.push(phone4 ? `••••${phone4}` : '••••----');
  return bits.join(' • ');
};

export default function Dashboard({ goHome }) {
  const S = useStore();
  const { state } = S;
  const [tab, setTab] = useState('specimens');
  const [selectedId, setSelectedId] = useState(state.specimens[0]?.id);
  const [filter, setFilter] = useState('ALL');
  const spec = state.specimens.find(s => s.id === selectedId) || state.specimens[0];
  const pending = state.ledger.filter(e => e.sync === 'pending').length;
  const chain = useMemo(() => D.verifyChain(state.ledger), [state.ledger]);


  // forms
  const [cForm, setCForm] = useState({ patCode:'', testType:D.TEST_TYPES[0], phc:D.PHCS[0], packTemp:'4.0', sealIntact:false, coldPackOk:false, volumeMl:'4', assignedLab:D.LABS[0], recollectionOf:'' });
  const [patientTab, setPatientTab] = useState('existing'); // 'existing' | 'new'
  const [patientQuery, setPatientQuery] = useState('');
  const [comboOpen, setComboOpen] = useState(false);
  const [comboIndex, setComboIndex] = useState(0);
  const [npForm, setNpForm] = useState(emptyPatientForm);
  const [handout, setHandout] = useState(null);
  const patientInputRef = useRef(null);
  const [otpInput, setOtpInput] = useState('');
  const [tempInput, setTempInput] = useState('4.5');
  const [resultInput, setResultInput] = useState('');
  const [pv, setPv] = useState({ id:'BC-00408', code:'PAT-2214' });
  const [pvOut, setPvOut] = useState(null);
  const [chainReport, setChainReport] = useState(null);
  const [printSpec, setPrintSpec] = useState(null);
  // Enterprise/ops surfaces (server alerts, notification outbox, SLA sweep,
  // FHIR/LIMS/BLE/metrics/backup diagnostics) are hidden by default for the
  // hackathon view; a technical judge opts in explicitly.
  const [showOps, setShowOps] = useState(false);

  // Route each signed-in staff member to their natural default workspace.
  useEffect(() => {
    const r = S.auth?.user?.role;
    if (!r) return;
    setTab(r === 'PHC_STAFF' ? 'collect'
      : (r === 'SUPERVISOR_MO' || r === 'DISTRICT_ADMIN') ? 'oversight'
      : 'specimens');
  }, [S.auth?.user?.role]);

  const authUser = S.auth?.user;
  const roleLabel = ROLE_LABELS[authUser?.role] || D.ROLES[state.role].label;
  const facility = authUser?.facility_id || D.ROLES[state.role].home;

  // Existing patients come from the custody ledger (pseudonym only) plus the
  // bounded local intake cache. Specimen/lab surfaces still see PAT-... only.
  const canSeeFullName = ['collector','supervisor','auditor'].includes(state.role);
  const knownPatients = useMemo(() => {
    const map = new Map();
    for (const s of [...state.specimens].reverse()) {
      if (s?.patCode && !map.has(s.patCode)) {
        map.set(s.patCode, {
          code: s.patCode, name:'', maskedName:'', age:'', sex:'', village:'', phone:'',
          ref:`${s.phc} · specimen ${s.id}`, source:'ledger',
        });
      }
    }
    for (const p of S.patients || []) {
      if (!p?.code) continue;
      const prev = map.get(p.code) || {};
      map.set(p.code, {
        ...prev,
        code: p.code,
        name: p.name || prev.name || '',
        maskedName: p.maskedName || prev.maskedName || '',
        age: p.age || prev.age || '', sex: p.sex || prev.sex || '',
        dob: p.dob || prev.dob || '', village: p.village || prev.village || '',
        phone: p.phone || prev.phone || '', familyOrAshaPhone: p.familyOrAshaPhone || '',
        bloodGroup: p.bloodGroup || 'Unknown', abhaId: p.abhaId || '',
        facility: p.facility || prev.facility || '', createdAt: p.createdAt || prev.createdAt,
        updatedAt: p.updatedAt || prev.updatedAt, lastUsedAt: p.lastUsedAt,
        piiStored: p.piiStored, syncState: p.syncState,
        ref: prev.ref || `${p.facility || 'PHC'} · ${p.piiStored ? 'PII encrypted' : 'queued locally'}`,
        source: 'registry',
      });
    }
    return Array.from(map.values());
  }, [state.specimens, S.patients]);
  const patientMatches = useMemo(() => {
    const q = patientQuery.trim().toLowerCase();
    if (!q) return knownPatients.slice(0, 8);
    const qDigits = q.replace(/\D/g, '');
    return knownPatients.filter(p => {
      const nm = String((canSeeFullName ? p.name : p.maskedName) || '').toLowerCase();
      return p.code.toLowerCase().includes(q)
        || nm.includes(q)
        || String(p.village || '').toLowerCase().includes(q)
        || (qDigits.length > 0 && last4(p.phone).includes(qDigits.slice(-4)))
        || String(p.ref || '').toLowerCase().includes(q);
    }).slice(0, 8);
  }, [knownPatients, patientQuery, canSeeFullName]);
  const selectedPatient = knownPatients.find(p => p.code === cForm.patCode);
  const pendingRecollection = useMemo(() => {
    if (!selectedPatient) return null;
    const ordered = new Set(state.ledger.filter(e => e.type === 'RECOLLECTION_ORDERED').map(e => e.specimenId));
    return state.specimens.find(s => s.patCode === selectedPatient.code
      && (s.status === 'REJECTED' || ordered.has(s.id))) || null;
  }, [selectedPatient, state.specimens, state.ledger]);
  const duplicatePatient = useMemo(
    () => D.findSoftDuplicate(S.patients || [], { name: npForm.name, phone: npForm.phone }),
    [S.patients, npForm.name, npForm.phone],
  );

  const choosePatient = (p) => {
    if (!p) return;
    setCForm(f => ({ ...f, patCode: p.code, recollectionOf:'' }));
    S.touchPatient?.(p.code);
    setPatientQuery('');
    setComboOpen(false);
    setComboIndex(0);
    setPatientTab('existing');
  };
  const changePatient = () => {
    setCForm(f => ({ ...f, patCode:'', recollectionOf:'' }));
    setPatientQuery('');
    setPatientTab('existing');
    setComboOpen(true);
    setTimeout(() => patientInputRef.current?.focus(), 0);
  };
  const submitNewPatient = async (e) => {
    e?.preventDefault?.();
    if (e?.stopPropagation) e.stopPropagation();
    const name = npForm.name.trim().replace(/\s+/g, ' ');
    const abha = npForm.abhaId.replace(/\D/g, '');
    if (!name) { S.setMsg({ kind:'err', text:'Enter the patient full name.' }); return; }
    if (name.length > 100) { S.setMsg({ kind:'err', text:'Patient name must be 100 characters or fewer.' }); return; }
    if (!npForm.age && !npForm.dob) { S.setMsg({ kind:'err', text:'Enter age (years) or date of birth.' }); return; }
    if (npForm.age && (!Number.isFinite(Number(npForm.age)) || Number(npForm.age) < 0 || Number(npForm.age) > 120)) {
      S.setMsg({ kind:'err', text:'Age must be between 0 and 120 years.' }); return;
    }
    if (!npForm.sex) { S.setMsg({ kind:'err', text:'Select sex.' }); return; }
    if (!npForm.phone.trim()) { S.setMsg({ kind:'err', text:'Enter the mobile number (family / ASHA phones are allowed to repeat).' }); return; }
    if (!npForm.village.trim()) { S.setMsg({ kind:'err', text:'Enter village / ward.' }); return; }
    if (abha && abha.length !== 14) { S.setMsg({ kind:'err', text:'ABHA ID must be 14 digits when provided (optional).' }); return; }
    if (!npForm.consent) { S.setMsg({ kind:'err', text:'Record patient consent before creating the PAT token.' }); return; }
    const rec = await S.createPatient({
      name, age:npForm.age, dob:npForm.dob, sex:npForm.sex, phone:npForm.phone,
      familyOrAshaPhone: npForm.useFamilyPhone ? npForm.familyPhone : '',
      village:npForm.village, bloodGroup:npForm.bloodGroup || 'Unknown', abhaId:abha, consent:npForm.consent,
    });
    if (!rec) return;
    choosePatient(rec);
    setNpForm(emptyPatientForm());
  };

  const openPhcFlow = () => { if (state.role !== 'collector' || !S.auth?.token) S.demoLogin('collector'); setTab('collect'); };
  const openLabFlow = () => {
    if (state.role !== 'labtech' || !S.auth?.token) S.demoLogin('labtech');
    const next = ['RECEIVED','QC_ACCEPTED','RESULT_LOCKED','WITH_COURIER','REJECTED']
      .map(st => state.specimens.find(s => s.status === st)).find(Boolean) || state.specimens[0];
    if (next) setSelectedId(next.id);
    setTab('specimens');
  };
  const openPathologistFlow = () => {
    if (state.role !== 'pathologist' || !S.auth?.token) S.demoLogin('pathologist');
    const next = state.specimens.find(s => s.status === 'RESULT_LOCKED')
      || state.specimens.find(s => s.status === 'QC_ACCEPTED')
      || state.specimens[0];
    if (next) setSelectedId(next.id);
    setTab('specimens');
  };
  const openPatientFlow = () => { setPvOut(null); setTab('verify'); };
  const pvRecollection = pvOut?.found && !pvOut.authorised && pvOut.specimen?.id
    ? state.specimens.find(s => s.recollectionOf === pvOut.specimen.id) : null;
  const showOversightTab = ['supervisor','auditor'].includes(state.role) || showOps;
  const tabs = [
    ['specimens','Specimens & custody'],
    ...(showOversightTab ? [['oversight','Oversight: exceptions & SLA']] : []),
    ['ledger','Hash ledger'],
    ['verify','Patient verification'],
  ];

  const act = (fn) => { try { fn(); } catch { /* message already shown */ } };

  const stats = [
    ['Specimens', state.specimens.length],
    ['With courier', state.specimens.filter(s => s.status==='WITH_COURIER').length],
    ['Authorised', state.specimens.filter(s => s.status==='AUTHORISED').length],
    ['QC rejected', state.specimens.filter(s => s.status==='REJECTED').length],
    ['Cold-chain flags', state.specimens.filter(s => s.excursion).length],
    ['Pending sync', pending],
  ];

  return (
    <div>
      <header className="site-header"><div className="inner">
        <button className="brand" style={{background:'none',border:'none',padding:0}} onClick={goHome}><Logo/> sample_setu</button>
        <span className="pill" style={{textTransform:'none',letterSpacing:0}}>Rural India · PHC → External Lab → Patient</span>
        <button className="btn btn-outline btn-sm" style={{marginLeft:'auto'}} onClick={goHome}>← Back to site</button>
      </div></header>

      <main className="dash">
        <div className="dash-top">
          <div className="signed-in-bar" data-testid="signed-in-bar">
            <div className="signed-in-who">
              <span className="small muted">Signed in</span>
              <strong>{authUser?.email || D.ROLES[state.role].actor}</strong>
              <span className="small muted">{roleLabel} · {facility}</span>
            </div>
            <span className="device-badge" data-testid="device-bound-badge">🔒 Device Bound · <span className="hash-mono">{S.auth?.deviceId || 'local-demo'}</span></span>
            {S.auth?.offline && <span className="status COLLECTED">Offline demo session</span>}
            <button className="btn btn-outline btn-sm" data-testid="sign-out-btn" onClick={() => S.signOut()}>Sign Out</button>
          </div>
          <div style={{marginLeft:'auto',display:'flex',gap:10,flexWrap:'wrap'}}>
            <button className="online-toggle" onClick={() => S.setOnline(!state.online)} title="Simulate losing/gaining connectivity">
              <span className={`online-dot${state.online?'':' off'}`}/>{state.online ? 'Online' : 'Offline'} — tap to toggle
            </button>
            <button className="btn btn-teal btn-sm" disabled={!state.online} onClick={() => act(() => S.sync())}>
              Sync now{pending ? ` (${pending} pending)` : ''}
            </button>
            <button className="btn btn-outline btn-sm" onClick={() => { S.resetDemo(); setSelectedId('BC-00408'); setChainReport(null); }}>Reset demo data</button>
          </div>
        </div>

        {!state.online && <div className="banner offline"><IconWifiOff size={19}/> You are OFFLINE. Nothing is broken: collect, hand off, test and authorise all keep working. Events are queued as <strong>pending</strong> and will sync in order when you go online. Try it — toggle Online, then Sync.</div>}
        {!chain.ok && <div className="banner broken">⚠ LEDGER INTEGRITY FAILURE at seq {chain.atSeq}: {chain.reason}. This is the tamper-evidence working as designed — find it in the Ledger tab.</div>}
        {chain.ok && state.ledger.length > 0 && <div className="banner ok">✓ Hash chain verified: {chain.count} events, every link intact (head <span className="hash-mono">{shortHash(state.ledger[state.ledger.length-1].hash,12)}</span>)</div>}
        {S.msg && <div className={`msg ${S.msg.kind}`}>{S.msg.text}</div>}

        <JudgeGuide S={S} setTab={setTab} selectSpecimen={(id) => { setSelectedId(id); }} />

        <div className="dash-flows" data-testid="primary-flows">
          <div className={`flow-card${tab==='collect' ? ' active' : ''}`}>
            <span className="flow-num">1</span>
            <div className="flow-copy">
              <strong>PHC Collect &amp; Dispatch</strong>
              <span className="small muted">Register specimen · pre-seal volume &amp; cold-pack check · <span className="hash-mono">BC-xxxx</span> barcode + offline QR/TOTP</span>
              <div className="flow-actions"><button className="btn btn-teal btn-sm" data-testid="flow-phc" onClick={openPhcFlow}>Start collection →</button></div>
            </div>
          </div>
          <div className={`flow-card${tab==='specimens' && ['labtech','pathologist'].includes(state.role) ? ' active' : ''}`}>
            <span className="flow-num">2</span>
            <div className="flow-copy">
              <strong>Lab Receive, QC &amp; Authorise</strong>
              <span className="small muted">Offline handoff verify · 2–8°C arrival check · Accept vs Reject hard-lock · Pathologist 2FA · Recollection</span>
              <div className="flow-actions">
                <button className="btn btn-teal btn-sm" data-testid="flow-lab" onClick={openLabFlow}>Open lab workflow →</button>
                <button className="btn btn-outline btn-sm" data-testid="flow-pathologist" onClick={openPathologistFlow}>Pathologist 2FA →</button>
              </div>
            </div>
          </div>
          <div className={`flow-card${tab==='verify' ? ' active' : ''}`}>
            <span className="flow-num">3</span>
            <div className="flow-copy">
              <strong>Track My Sample (Patient)</strong>
              <span className="small muted">Public <span className="hash-mono">BC-xxxx</span> + <span className="hash-mono">PAT-xxxx</span> lookup — valid report or active recollection status, no login needed.</span>
              <div className="flow-actions"><button className="btn btn-teal btn-sm" data-testid="flow-patient" onClick={openPatientFlow}>Track sample →</button></div>
            </div>
          </div>
        </div>

        <div className="stats">{stats.map(([l,n]) => <div className="stat" key={l}><div className="n">{n}</div><div className="l">{l}</div></div>)}</div>

        <div className="tabs">
          {tabs.map(([k,l]) => (
            <button key={k} className={`tab${tab===k?' active':''}`} onClick={() => setTab(k)}>{l}</button>
          ))}
          <button className={`tab${showOps?' active':''}`} data-testid="ops-toggle" aria-expanded={showOps}
            style={{marginLeft:'auto'}} title="Technical judge view: server alerts, notification outbox, SLA sweep"
            onClick={() => { const next = !showOps; setShowOps(next); if (next) setTab('oversight'); else if (tab === 'oversight' && !['supervisor','auditor'].includes(state.role)) setTab('specimens'); }}>
            ⚙ Advanced / Ops {showOps ? '▲' : '▼'}
          </button>
        </div>

        {tab === 'collect' && (
          <div className="grid2">
            <div>
            <form className="panel" onSubmit={e => {
              e.preventDefault();
              if (!cForm.patCode) { S.setMsg({ kind:'err', text:'Select an existing patient or register a new patient before registering the specimen.' }); return; }
              act(() => {
                const out = S.collect({ ...cForm, recollectionOf: cForm.recollectionOf || undefined });
                const pat = (S.patients || []).find(p => p.code === out.specimen.patCode);
                setHandout({
                  pid: out.specimen.patCode, barcode: out.specimen.id,
                  name: pat?.name || '', testType: out.specimen.testType, phc: out.specimen.phc,
                });
                setSelectedId(out.specimen.id);
                setTab('specimens');
              });
            }}>
              <h3>Register a specimen (PHC Collector)</h3>
              <p className="small">Pick an existing pseudonym or register a first-time patient. The tube label carries only <span className="hash-mono">PAT-XXX-XXXXX</span>; identity stays in the encrypted PHC record. Packing temperature is written into the first hash-chained event.</p>
              <div className="field patient-field">
                <span>Patient — pseudonymised <span className="hash-mono">PAT-…</span></span>
                <div className="patient-tabs" role="tablist" aria-label="Patient selection">
                  <button type="button" role="tab" id="patient-tab-existing" aria-selected={patientTab==='existing'}
                    aria-controls="patient-panel-existing" data-testid="patient-tab-existing"
                    className={`patient-tab${patientTab==='existing' ? ' active' : ''}`}
                    onClick={() => { setPatientTab('existing'); setComboOpen(true); }}>
                    Existing patient
                  </button>
                  <button type="button" role="tab" id="patient-tab-new" aria-selected={patientTab==='new'}
                    aria-controls="patient-panel-new" data-testid="patient-tab-new"
                    className={`patient-tab${patientTab==='new' ? ' active' : ''}`}
                    onClick={() => setPatientTab('new')}>
                    + New patient
                  </button>
                </div>

                {patientTab === 'existing' && (
                  <div id="patient-panel-existing" role="tabpanel" aria-labelledby="patient-tab-existing" className="patient-pane">
                    <div className="patient-picker-row">
                      <div className="combobox-wrap">
                        <input ref={patientInputRef} data-testid="patient-search" role="combobox"
                          aria-expanded={comboOpen} aria-controls="patient-listbox" aria-autocomplete="list"
                          aria-activedescendant={comboOpen && patientMatches[comboIndex] ? `patient-option-${comboIndex}` : undefined}
                          value={patientQuery}
                          onChange={e => { setPatientQuery(e.target.value); setComboOpen(true); setComboIndex(0); }}
                          onFocus={() => setComboOpen(true)}
                          onBlur={() => setTimeout(() => setComboOpen(false), 180)}
                          onKeyDown={e => {
                            if (e.key === 'ArrowDown') { e.preventDefault(); setComboOpen(true); setComboIndex(i => Math.min(Math.max(0, patientMatches.length - 1), (comboOpen ? i + 1 : 0))); }
                            else if (e.key === 'ArrowUp') { e.preventDefault(); setComboOpen(true); setComboIndex(i => Math.max(0, i - 1)); }
                            else if (e.key === 'Enter' && comboOpen && patientMatches[comboIndex]) { e.preventDefault(); choosePatient(patientMatches[comboIndex]); }
                            else if (e.key === 'Escape') { setComboOpen(false); }
                          }}
                          placeholder="Search by name, PAT code, village, or last 4 phone digits…" />
                        <span className="combobox-caret" aria-hidden="true">▾</span>
                      </div>
                      <button type="button" className="btn btn-outline btn-sm" data-testid="new-patient-btn" onClick={() => { setPatientTab('new'); setComboOpen(false); }}>+ New Patient</button>
                    </div>
                    {comboOpen && (
                      <ul className="patient-options" data-testid="patient-options" id="patient-listbox" role="listbox" aria-label="Matching patients">
                        {patientMatches.length ? patientMatches.map((p, idx) => {
                          const full = canSeeFullName ? (p.name || '') : '';
                          const shown = full || p.maskedName || 'Pseudonymised ledger record';
                          return (
                            <li key={p.code} id={`patient-option-${idx}`} role="option"
                              aria-selected={comboIndex === idx} className={`patient-option${cForm.patCode===p.code ? ' selected' : ''}${comboIndex===idx ? ' active' : ''}`}
                              onMouseDown={e => { e.preventDefault(); choosePatient(p); }}
                              onMouseEnter={() => setComboIndex(idx)}>
                              <span className="patient-option-main">
                                <span className="patient-option-name">{shown}</span>
                                <span className="patient-option-meta">{p.source === 'registry' || p.age || p.sex || p.village ? patientMeta(p) : p.ref}</span>
                              </span>
                              <span className="pid-badge">{p.code}</span>
                            </li>
                          );
                        }) : <li className="patient-option-empty">No match — use <strong>+ New Patient</strong> for a first-time registration.</li>}
                      </ul>
                    )}
                    {selectedPatient
                      ? <div className="patient-selected-card" data-testid="patient-selected">
                          <div className="patient-selected-main">
                            <div className="patient-selected-name">{canSeeFullName ? (selectedPatient.name || selectedPatient.maskedName || 'Pseudonymised ledger record') : (selectedPatient.maskedName || 'Pseudonymised ledger record')}</div>
                            <div className="patient-selected-meta">
                              <span className="pid-badge">{selectedPatient.code}</span>
                              <span>{selectedPatient.source === 'registry' || selectedPatient.age || selectedPatient.sex || selectedPatient.village ? patientMeta(selectedPatient) : selectedPatient.ref}</span>
                            </div>
                          </div>
                          <button type="button" className="btn btn-outline btn-sm" data-testid="change-patient-btn" onClick={changePatient}>Change</button>
                        </div>
                      : <div className="small muted" style={{marginTop:6}}>No patient selected — search above or register a first-time patient.</div>}
                    {pendingRecollection && (
                      <div className="banner recollection-banner" data-testid="pending-recollection-banner">
                        <span>Pending recollection for <strong className="hash-mono">{pendingRecollection.id}</strong> — link this new sample?</span>
                        <button type="button" className="btn btn-outline btn-sm" data-testid="link-recollection-btn"
                          onClick={() => setCForm(f => ({ ...f, recollectionOf: pendingRecollection.id }))}>
                          {cForm.recollectionOf === pendingRecollection.id ? '✓ Linked to new sample' : 'Link this new sample'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {patientTab === 'new' && (
                  <div id="patient-panel-new" role="tabpanel" aria-labelledby="patient-tab-new" className="patient-pane new-patient-inline" data-testid="new-patient-panel"
                    onKeyDown={e => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); e.stopPropagation(); submitNewPatient(); } }}>
                    <p className="small muted">Full PII is encrypted at rest with AES-256-GCM. Mobile numbers are not unique — families and ASHA workers often share one phone. The tube label only ever carries the pseudonym.</p>
                    <div className="intake-grid">
                      <label className="field"><span>Full Name <em className="req">*</em></span>
                        <input data-testid="new-patient-name" maxLength={100} value={npForm.name}
                          onChange={e => setNpForm({ ...npForm, name:e.target.value })}
                          placeholder="e.g. Sunita Devi (spaces / initials allowed, up to 100 chars)" required /></label>
                      <label className="field"><span>Age (years) <em className="req">*</em></span>
                        <input data-testid="new-patient-age" type="number" min="0" max="120" value={npForm.age}
                          onChange={e => setNpForm({ ...npForm, age:e.target.value })} placeholder="e.g. 34" required /></label>
                      <label className="field"><span>Date of birth (optional)</span>
                        <input data-testid="new-patient-dob" type="date" value={npForm.dob}
                          onChange={e => setNpForm({ ...npForm, dob:e.target.value })} /></label>
                      <label className="field"><span>Sex <em className="req">*</em></span>
                        <select data-testid="new-patient-sex" value={npForm.sex} onChange={e => setNpForm({ ...npForm, sex:e.target.value })} required>
                          <option value="">Select…</option><option>F</option><option>M</option><option>Other</option>
                        </select></label>
                      <label className="field"><span>Mobile Number <em className="req">*</em> <span className="small muted">(may repeat)</span></span>
                        <input data-testid="new-patient-phone" inputMode="tel" value={npForm.phone}
                          onChange={e => setNpForm({ ...npForm, phone:e.target.value })} placeholder="+91…" required /></label>
                      <label className="field"><span>Village / Ward <em className="req">*</em></span>
                        <input data-testid="new-patient-village" value={npForm.village}
                          onChange={e => setNpForm({ ...npForm, village:e.target.value })} placeholder="e.g. Kusumpur" required /></label>
                      <label className="field"><span>Blood Group <span className="small muted">(optional, defaults to Unknown)</span></span>
                        <select data-testid="new-patient-blood" value={npForm.bloodGroup} onChange={e => setNpForm({ ...npForm, bloodGroup:e.target.value })}>
                          {BLOOD_GROUPS.map(b => <option key={b}>{b}</option>)}
                        </select></label>
                      <label className="field"><span>ABHA ID <span className="small muted">(optional, 14 digits)</span></span>
                        <input data-testid="new-patient-abha" inputMode="numeric" maxLength={14} value={npForm.abhaId}
                          onChange={e => setNpForm({ ...npForm, abhaId:e.target.value.replace(/\D/g, '').slice(0, 14) })} placeholder="12345678901234" /></label>
                    </div>
                    <label className="checkrow"><input data-testid="new-patient-family-phone-toggle" type="checkbox" checked={npForm.useFamilyPhone}
                      onChange={e => setNpForm({ ...npForm, useFamilyPhone:e.target.checked })} />
                      <span>This mobile is a <strong>Family / ASHA phone</strong> shared by more than one patient.</span></label>
                    {npForm.useFamilyPhone && (
                      <label className="field"><span>Family / ASHA Phone (optional)</span>
                        <input data-testid="new-patient-family-phone" inputMode="tel" value={npForm.familyPhone}
                          onChange={e => setNpForm({ ...npForm, familyPhone:e.target.value })} placeholder="+91…" /></label>
                    )}
                    {duplicatePatient && (
                      <div className="banner duplicate-warning" data-testid="duplicate-warning">
                        <span>Possible existing patient: <strong>{canSeeFullName ? (duplicatePatient.name || duplicatePatient.maskedName) : duplicatePatient.maskedName}</strong> ({duplicatePatient.code}, {patientMeta(duplicatePatient)}). Use existing instead?</span>
                        <button type="button" className="btn btn-outline btn-sm" data-testid="use-existing-btn"
                          onClick={() => { choosePatient(duplicatePatient); setNpForm(emptyPatientForm()); }}>Use existing patient</button>
                      </div>
                    )}
                    <label className="checkrow"><input data-testid="new-patient-consent" type="checkbox" checked={npForm.consent}
                      onChange={e => setNpForm({ ...npForm, consent:e.target.checked })} />
                      <span>Patient consent recorded for diagnostic use and DPDP-compliant encrypted storage.</span></label>
                    <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                      <button className="btn btn-teal" type="button" data-testid="create-patient-btn" onClick={submitNewPatient}>Create patient &amp; select</button>
                      <button className="btn btn-outline" type="button" onClick={() => { setPatientTab('existing'); setNpForm(emptyPatientForm()); }}>Cancel</button>
                    </div>
                  </div>
                )}
              </div>
              <label className="field"><span>Test Type</span>
                <select data-testid="test-type-select" value={cForm.testType} onChange={e=>setCForm({...cForm,testType:e.target.value})}>
                  {D.TEST_TYPES.map(t=><option key={t} value={t}>{D.TEST_TYPE_LABELS?.[t] || t} — {t}</option>)}
                </select></label>
              <label className="field"><span>Collecting facility</span>
                <select value={cForm.phc} onChange={e=>setCForm({...cForm,phc:e.target.value})}>{D.PHCS.map(t=><option key={t}>{t}</option>)}</select></label>
              <label className="field"><span>Collected volume (mL) — {cForm.testType} requires ≥ {D.MIN_VOLUME_ML[cForm.testType]} mL</span>
                <input type="number" step="0.5" min="0" value={cForm.volumeMl} onChange={e=>setCForm({...cForm,volumeMl:e.target.value})} required/>
                <span style={{display:'block',marginTop:4}}>Try 1 mL for a CBC: registration is hard-blocked before sealing — no wasted journey.</span></label>
              <label className="field"><span>Assigned laboratory</span>
                <select value={cForm.assignedLab} onChange={e=>setCForm({...cForm,assignedLab:e.target.value})}>{D.LABS.map(t=><option key={t}>{t}</option>)}</select></label>
              <label className="field"><span>Packing temperature (°C) — must be 2–8</span>
                <input type="number" step="0.1" value={cForm.packTemp} onChange={e=>setCForm({...cForm,packTemp:e.target.value})} required/></label>
              <label className="checkrow"><input type="checkbox" checked={cForm.sealIntact} onChange={e=>setCForm({...cForm,sealIntact:e.target.checked})}/>
                <span>Pre-seal check 1/2: tamper-evident seal intact and barcode label affixed to the tube (not the cap).</span></label>
              <label className="checkrow"><input type="checkbox" checked={cForm.coldPackOk} onChange={e=>setCForm({...cForm,coldPackOk:e.target.checked})}/>
                <span>Pre-seal check 2/2: conditioned cold packs / cold box ready (2–8°C maintained in transit).</span></label>
              <button className="btn btn-teal" type="submit">Generate barcode &amp; register</button>
              {state.role !== 'collector' && <p className="small" style={{marginTop:10}}>Note: you are acting as <strong>{D.ROLES[state.role].label}</strong> — registration will be refused. Switch to the PHC Nurse demo role from <strong>Demo Mode</strong> below.</p>}
            </form>
            </div>
            <div className="panel">
              <h3>What the courier will scan</h3>
              <p className="small">Each registered specimen gets a label like this. The QR payload carries the specimen ID, patient code, test and current chain head — checkable at any desk, online or not.</p>
              {spec ? <div className="label-card">
                <div style={{display:'flex',justifyContent:'center',gap:18,alignItems:'center',flexWrap:'wrap'}}>
                  <RealQR payload={qrFor(spec, state.ledger, S.auth?.secretHex)} size={86} label={`Handoff QR for ${spec.id}`}/>
                  <div style={{textAlign:'left'}}><RealBarcode text={spec.id} height={40}/><div className="hash-mono" style={{fontWeight:800,marginTop:4}}>{spec.id} · {spec.patCode}</div></div>
                </div>
                <div className="small muted" style={{marginTop:8}}>Latest specimen: {spec.id} — {spec.testType} · {spec.phc}</div>
              </div> : <p className="muted">No specimens yet.</p>}
              <p className="small muted" style={{marginTop:12}}>Real codes, generated on-device: the 1D label is a true Code-128 encoding of the specimen ID (scan it with any barcode app), and the QR carries the signed dynamic handoff payload for the next stage (ID · stage · TOTP counter · chain-head prefix · HMAC signature). Both render offline — no external service involved. Payload text is shown in the specimen detail.</p>
            </div>
          </div>
        )}

        {tab === 'specimens' && (
          <div className="spec-grid">
            <div>
              <div className="inline-form" style={{marginBottom:12}}>
                <label className="field"><span>Filter by status</span>
                  <select value={filter} onChange={e=>setFilter(e.target.value)}>
                    <option>ALL</option>{D.STATUSES.map(s=><option key={s}>{s}</option>)}
                  </select></label>
              </div>
              {state.specimens.filter(s => filter==='ALL' || s.status===filter).map(s => (
                <button key={s.id} className={`spec-item${spec && spec.id===s.id?' selected':''}`} onClick={() => { setSelectedId(s.id); setOtpInput(''); }}>
                  <span className="row1"><strong className="hash-mono">{s.id}</strong><span className={`status ${s.status}`}>{s.status.replace(/_/g,' ')}</span></span>
                  <span className="small muted" style={{display:'block',marginTop:7}}>{s.testType} · {s.phc}<br/>{s.patCode} · collected {fmt(s.collectedAt)}{s.excursion ? ' · ⚠ cold-chain excursion' : ''}</span>
                </button>
              ))}
              {!state.specimens.length && <p className="muted">No specimens. Register one in “Collect specimen”.</p>}
            </div>
            {spec && <SpecimenDetail spec={spec} S={S} act={act} onPrint={() => setPrintSpec(spec)} onSelectSpecimen={(id) => setSelectedId(id)}
              otpInput={otpInput} setOtpInput={setOtpInput} tempInput={tempInput} setTempInput={setTempInput}
              resultInput={resultInput} setResultInput={setResultInput} allEvents={state.ledger} />}
          </div>
        )}

        {tab === 'ledger' && (
          <div className="panel">
            <div style={{display:'flex',gap:12,flexWrap:'wrap',alignItems:'center'}}>
              <h3 style={{margin:0}}>Hash-chained custody ledger</h3>
              <span className="small muted">{state.ledger.length} events · {pending} pending sync</span>
              <span style={{marginLeft:'auto',display:'flex',gap:8,flexWrap:'wrap'}}>
                <button className="btn btn-outline btn-sm" onClick={() => setChainReport(D.verifyChain(state.ledger))}>Verify chain</button>
                <button className="btn btn-outline btn-sm" onClick={() => act(() => S.reconcile())}>Reconcile duplicates</button>
                <button className="btn btn-outline btn-sm" onClick={() => act(() => S.duplicatePacket())}>Simulate duplicate packet</button>
                <button className="btn btn-outline btn-sm" onClick={() => act(() => S.tamper())}>Auditor tool: simulate tampering</button>
              </span>
            </div>
            {chainReport && <div className={`msg ${chainReport.ok?'ok':'err'}`}>{chainReport.ok ? `✓ Chain intact — ${chainReport.count} events verified link-by-link.` : `✗ BROKEN at seq ${chainReport.atSeq}: ${chainReport.reason}`}</div>}
            <div style={{overflowX:'auto'}}>
            <table className="ledger"><thead><tr><th>Seq</th><th>Time</th><th>Specimen</th><th>Event</th><th>Actor / Role</th><th>Payload</th><th>Hash ← Prev</th><th>Sync</th></tr></thead>
              <tbody>{[...state.ledger].reverse().map(ev => (
                <tr key={ev.seq} style={!chain.ok && ev.seq===chain.atSeq ? {background:'#fdecec'} : undefined}>
                  <td>{ev.seq}</td><td style={{whiteSpace:'nowrap'}}>{fmt(ev.ts)}</td><td className="hash-mono">{ev.specimenId}</td>
                  <td><strong>{ev.type}</strong></td><td>{ev.actor}<br/><span className="muted small">{D.ROLES[ev.role]?.label}</span></td>
                  <td style={{minWidth:200}}>{ev.payload}</td>
                  <td className="hash-mono">{shortHash(ev.hash,10)}<br/><span className="muted">← {shortHash(ev.prevHash,10)}</span></td>
                  <td><span className={`sync-badge ${ev.sync}`}>{ev.sync}</span></td>
                </tr>))}
              </tbody></table></div>
            <p className="small muted">Reconciliation rule: canonical order is hash-chain order (seq), never device timestamps or arrival time. Duplicate packets (same hash) are dropped by <em>Reconcile</em>. {D.clockSkewReport(state.ledger).length > 0 && <span>Clock-skew detected at seq {D.clockSkewReport(state.ledger).map(x=>x.seq).join(', ')} (device time went backwards vs chain order — flagged, not fatal).</span>}</p>
            <p className="small muted">Tip for judges: tamper simulation edits the most recent RESULT_LOCKED payload without re-hashing. “Verify chain” then fails at exactly that sequence — then Reset demo data to restore.</p>
          </div>
        )}

        {tab === 'oversight' && <Oversight S={S} act={act} showOps={showOps} selectSpecimen={(id) => { setSelectedId(id); setTab('specimens'); }} />}

        {tab === 'verify' && (
          <div className="grid2">
            <form className="panel" onSubmit={async e => { e.preventDefault();
              const local = D.patientLookup(state, pv.id, pv.code);
              const remote = await S.patientLookupRemote(pv.id, pv.code);
              if (remote && !remote.notFound) setPvOut({ found: true, authorised: remote.released, specimen: local.specimen || { id: remote.specimen_id }, reason: remote.message, report: remote.report });
              else setPvOut(local);
            }}>
              <h3>Track My Sample — patient / PHC report verification</h3>
              <p className="small">Public anti-ghost-report check: a result is shown <strong>only</strong> if the specimen completed the full custody chain and was authorised by the pathologist. Try <span className="hash-mono">BC-00408 / PAT-2214</span> (authorised), <span className="hash-mono">BC-00409 / PAT-1987</span> (still in transit), or <span className="hash-mono">BC-00411 / PAT-1755</span> (excursion → recollection).</p>
              <label className="field"><span>Specimen barcode ID</span><input value={pv.id} onChange={e=>setPv({...pv,id:e.target.value})} required/></label>
              <label className="field"><span>Patient code on the token</span><input value={pv.code} onChange={e=>setPv({...pv,code:e.target.value})} required/></label>
              <button className="btn btn-teal" type="submit">Verify report</button>
            </form>
            <div className="panel">
              <h3>Verification result</h3>
              {!pvOut && <p className="muted">Enter a barcode + patient code to verify.</p>}
              {pvOut && !pvOut.found && <div className="msg err">{pvOut.reason}</div>}
              {pvOut && pvOut.found && !pvOut.authorised && <div className="msg info">
                <strong>No authorised report exists.</strong> {pvOut.reason}<br/>
                <span className="small">Any paper/SMS claiming otherwise for this barcode is not backed by the ledger.</span>
                {pvRecollection && <div data-testid="recollection-status" style={{marginTop:8}}>
                  <strong>Active recollection:</strong> new tube <span className="hash-mono">{pvRecollection.id}</span> · {pvRecollection.status.replace(/_/g,' ')} · linked to {pvOut.specimen.id}. The PHC must confirm the pre-seal check before dispatch; this old barcode can never produce a report.
                </div>}
              </div>}
              {pvOut && pvOut.authorised && <div>
                <div className="msg ok">✓ Authorised report found for {pvOut.specimen.id}.</div>
                <p><strong>{pvOut.specimen.testType}</strong> · {pvOut.specimen.phc}</p>
                <p style={{fontSize:17}}>{pvOut.report?.result_text ?? pvOut.specimen.result}</p>
                <p className="small muted">Authorised by {pvOut.specimen.authorisedBy || pvOut.report?.authorised_by} · {pvOut.specimen.authorisedAt ? fmt(pvOut.specimen.authorisedAt) : pvOut.report?.authorised_at}<br/>Result lock hash: <span className="hash-mono">{pvOut.report?.result_hash || pvOut.specimen.resultHash}</span></p>
              </div>}
            </div>
          </div>
        )}
        <PrintLabelModal spec={printSpec} onClose={() => setPrintSpec(null)} />
        <PatientHandoutSlip handout={handout} onClose={() => setHandout(null)} />
        <DemoDrawer />
      </main>
    </div>
  );
}

function Oversight({ S, act, selectSpecimen, showOps = false }) {
  const { state } = S;
  const m = D.metrics(state);
  const exceptions = D.exceptionList(state);
  const [srvAlerts, setSrvAlerts] = useState(null);
  const [srvNotifs, setSrvNotifs] = useState(null);
  const [srvMsg, setSrvMsg] = useState('');
  const loadSrv = async () => {
    const h = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
    try {
      const [a, n] = await Promise.all([fetch('/api/alerts', { headers: h }), fetch('/api/notifications', { headers: h })]);
      if (!a.ok || !n.ok) throw new Error(`api ${a.status}/${n.status}`);
      setSrvAlerts((await a.json()).alerts);
      setSrvNotifs((await n.json()).notifications);
      setSrvMsg('');
    } catch {
      setSrvAlerts(null); setSrvNotifs(null);
      setSrvMsg(S.auth?.token ? 'API server unreachable — showing local exception queue only (offline fallback).' : 'Sign in as Supervising Clinician / District Admin (demo buttons above) to load live server alerts; showing local queue only.');
    }
  };
  useEffect(() => { if (showOps) loadSrv(); }, [S.auth?.token, showOps]);
  const runSweep = async () => {
    const h = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
    try {
      const r = await fetch('/api/worker/sweep', { method: 'POST', headers: h });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setSrvMsg(`SLA sweep done: ${b.alertsCreated} new alert(s), ${b.notificationsQueued} notification(s) queued.`);
    } catch (e) { setSrvMsg(`Sweep unavailable: ${e.message} — API offline or sign in as Supervisor/Admin.`); }
    loadSrv();
  };
  return (
    <div>
      <div className="stats" style={{gridTemplateColumns:'repeat(5,1fr)'}}>
        <div className="stat"><div className="n">{m.slaPct === null ? '—' : m.slaPct + '%'}</div><div className="l">Received ≤{D.SLA_HOURS}h SLA</div></div>
        <div className="stat"><div className="n">{m.avgTransitH === null ? '—' : m.avgTransitH.toFixed(1) + 'h'}</div><div className="l">Avg collect→receipt</div></div>
        <div className="stat"><div className="n">{m.rejectionRate}%</div><div className="l">QC rejection rate</div></div>
        <div className="stat"><div className="n">{m.excursionRate}%</div><div className="l">Cold-chain excursion rate</div></div>
        <div className="stat"><div className="n">{m.stuck.length + exceptions.length}</div><div className="l">Open exceptions / stuck</div></div>
      </div>
      <div className="grid2">
        <div className="panel">
          <h3>Exception queue (Supervising Clinician)</h3>
          <p className="small">Excursions, QC rejections, quarantines, courier delays and dispatched-but-never-acknowledged specimens — one shared view instead of siloed registers. As <strong>Supervising Clinician / MO</strong>, open a specimen to order <strong>Recollection</strong> or <strong>Reassignment</strong>.</p>
          {!exceptions.length && <p className="muted">No exceptions. (Seed note: BC-00409 is dispatched-but-unacknowledged and BC-00411 has an excursion — if the queue is empty, demo data was changed.)</p>}
          {exceptions.map(s => (
            <button key={s.id} className="spec-item" onClick={() => selectSpecimen(s.id)}>
              <span className="row1"><strong className="hash-mono">{s.id}</strong><span className={`status ${s.status}`}>{s.status.replace(/_/g,' ')}</span></span>
              <span className="small muted" style={{display:'block',marginTop:6}}>
                {[s.excursion && '⚠ cold-chain excursion', s.qc?.result==='REJECT' && `QC rejected: ${s.qc.reason}`, s.delays?.length && `${s.delays.length} delay report(s)`, D.isStuck(s) && `STUCK: ${D.isStuck(s)}`].filter(Boolean).join(' · ')}
              </span>
            </button>
          ))}
        </div>
        <div className="panel">
          <h3>District Admin metrics</h3>
          <p className="small">Derived live from the ledger — no separate manual registers to contradict each other.</p>
          <h4 style={{margin:'12px 0 6px'}}>Rejections by reason</h4>
          {Object.keys(m.byReason).length ? Object.entries(m.byReason).map(([r,n]) => <p key={r} className="small" style={{margin:'3px 0'}}>{r}: <strong>{n}</strong></p>) : <p className="small muted">None yet in the seeded data — QC-reject BC-00409 after receiving it to see this populate.</p>}
          <h4 style={{margin:'14px 0 6px'}}>By collection facility</h4>
          <table className="ledger"><thead><tr><th>PHC</th><th>Total</th><th>Rejected</th><th>Excursions</th></tr></thead>
            <tbody>{Object.entries(m.byPhc).map(([phc,v]) => <tr key={phc}><td>{phc}</td><td>{v.total}</td><td>{v.rejected}</td><td>{v.excursion}</td></tr>)}</tbody></table>
          <p className="small muted" style={{marginTop:12}}>Clock-skew (device timestamps out of chain order): {m.clockSkew.length ? m.clockSkew.map(x => `seq ${x.seq}`).join(', ') : 'none'}. Reconciliation always uses hash-chain order.</p>
        </div>
      </div>
      {showOps && (
        <div className="panel" style={{marginTop:20}} data-testid="server-alerts-feed">
          <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
            <h3 style={{margin:0}}>Server alerts &amp; notification outbox</h3>
            <span className="small muted" style={{fontWeight:700}}>Advanced / Ops — server-side worker &amp; gateway diagnostics</span>
            <button className="btn btn-teal btn-sm" data-testid="sweep-btn" style={{marginLeft:'auto'}} onClick={runSweep}>Run SLA Sweep</button>
            <button className="btn btn-outline btn-sm" onClick={loadSrv}>Refresh</button>
          </div>
          {srvMsg && <div className="msg info">{srvMsg}</div>}
          {srvAlerts ? <>
            <h4 style={{margin:'14px 0 6px'}}>Exception alerts (Postgres)</h4>
            {!srvAlerts.length && <p className="small muted">No server alerts yet — run the SLA sweep (worker also runs every minute server-side).</p>}
            {srvAlerts.slice(0, 8).map(a => (
              <p key={a.alert_id} className="small" style={{margin:'4px 0'}}><span className={`status ${a.severity === 'CRITICAL' ? 'REJECTED' : a.severity === 'HIGH' ? 'QUARANTINED' : 'RECEIVED'}`}>{a.alert_type}</span>{' '}
                <strong className="hash-mono">{a.specimen_id}</strong> · {a.status} · {a.message}</p>
            ))}
            <h4 style={{margin:'14px 0 6px'}}>Notification outbox</h4>
            {!srvNotifs?.length && <p className="small muted">Outbox empty.</p>}
            {srvNotifs?.slice(0, 8).map(n => (
              <p key={n.notif_id} className="small" style={{margin:'4px 0'}}><span className="status">{n.channel}</span>{' '}
                → <strong>{n.recipient_role}</strong> ({n.recipient_target}) · {n.status} · {n.body}</p>
            ))}
          </> : <p className="small muted">Live server feed loads when signed in as Supervisor/Admin with the API running; the local queue above always works offline.</p>}
        </div>
      )}
    </div>
  );
}

function SpecimenDetail({ spec, S, act, otpInput, setOtpInput, tempInput, setTempInput, resultInput, setResultInput, allEvents, onPrint, onSelectSpecimen }) {
  const [qcReason, setQcReason] = useState(D.QC_REJECT_REASONS[0]);
  const [delayReason, setDelayReason] = useState(D.DELAY_REASONS[0]);
  const [landmark, setLandmark] = useState('');
  const [preSealVol, setPreSealVol] = useState('');
  const [reLab, setReLab] = useState(D.LABS[1]);
  const [reCourier, setReCourier] = useState('');
  const [scanOpen, setScanOpen] = useState(false);
  const [scanOk, setScanOk] = useState(null);
  const [copied, setCopied] = useState(false);
  const [twoFa, setTwoFa] = useState('');
  const events = allEvents.filter(e => e.specimenId === spec.id);
  const arrivalTemp = Number(tempInput);
  const arrivalEntered = String(tempInput).trim() !== '' && Number.isFinite(arrivalTemp);
  const arrivalPass = arrivalEntered && D.inTempRange(arrivalTemp);
  const issues = [];
  if (spec.excursion) issues.push('Cold-chain excursion on record — authorisation is permanently blocked; the Supervising Clinician can order recollection.');
  if (!spec.preSealConfirmed) issues.push('Recollected specimen: PHC pre-seal volume/cold-pack check not yet confirmed — handoff is blocked until it is.');
  const otpSession = S.otpSession && S.otpSession.specimenId === spec.id ? S.otpSession : null;
  return (
    <div className="panel">
      <div style={{display:'flex',gap:14,flexWrap:'wrap',alignItems:'flex-start'}}>
        <div>
          <h3 style={{marginBottom:2}} className="hash-mono">{spec.id}</h3>
          <div className="small muted">{spec.testType} · {spec.phc} · patient {spec.patCode}<br/>Collected {fmt(spec.collectedAt)} by {spec.collector}{spec.volumeMl ? ` · ${spec.volumeMl}mL` : ' · volume check pending'} · → {spec.assignedLab}{spec.recollectionOf ? ` · RECOLLECTION of ${spec.recollectionOf}` : ''}{D.isStuck(spec) ? ` · ⚠ STUCK: ${D.isStuck(spec)}` : ''}</div>
        </div>
        <span style={{marginLeft:'auto',display:'flex',gap:8,alignItems:'center'}}><button className="btn btn-outline btn-sm" data-testid="print-label-btn" onClick={() => onPrint && onPrint()}>🖨 Print Label</button><span className={`status ${spec.status}`} style={{fontSize:13,padding:'7px 14px'}}>{spec.status.replace(/_/g,' ')}</span></span>
      </div>

      <div className="custody-pass">
        <div className="custody-pass-head">
          <span>Specimen Identity &amp; Custody Pass</span>
          <span className="small muted">Next handoff: stage {nextHandoffStage(spec)} · scan to verify</span>
        </div>
        <div className="custody-pass-grid">
          <div className="custody-qr">
            <RealQR payload={qrFor(spec, allEvents, S.auth?.secretHex)} size={104} label={`Handoff QR for ${spec.id}`}/>
            <span className="small muted">Signed handoff QR</span>
          </div>
          <div className="custody-barcode">
            <RealBarcode text={spec.id} height={52}/>
            <div className="hash-mono" style={{fontWeight:800,marginTop:6}}>{spec.id} · {spec.patCode} · {spec.testType}</div>
            <button className="btn btn-outline btn-sm" data-testid="copy-payload-btn" style={{marginTop:10}}
              onClick={async () => { try { await navigator.clipboard.writeText(qrFor(spec, allEvents, S.auth?.secretHex)); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied('failed'); setTimeout(() => setCopied(false), 2000); } }}>
              {copied === true ? '✓ Payload copied' : copied === 'failed' ? 'Copy failed — use Inspect below' : '⧉ Copy Payload'}
            </button>
          </div>
        </div>
        <details className="payload-details">
          <summary>Inspect Signed Payload</summary>
          <div className="hash-mono payload-json">{qrFor(spec, allEvents, S.auth?.secretHex)}</div>
          <div className="small muted" style={{marginTop:6}}>Signed JSON the QR encodes: specimen · stage · TOTP counter · chain-head prefix · patient code · HMAC signature — verified locally on scan.</div>
        </details>
      </div>

      {issues.map((t,i) => <div key={i} className="msg err" style={{marginTop:12}}>{t}</div>)}

      <h4 style={{margin:'18px 0 4px'}}><IconThermo size={18}/> Temperature readings on record (2–8°C required)</h4>
      <div className="range-wrap">
        <div className={`range-track${spec.excursion ? ' excursion' : ''}`} role="img"
          aria-label={`Cold-chain readings ${spec.tempReadings.map(r => r.temp + '°C').join(', ')}; safe band 2 to 8 degrees`}>
          {spec.tempReadings.map((r,i) => {
            const pct = Math.min(100, Math.max(0, (r.temp / 14) * 100));
            const bad = !D.inTempRange(r.temp);
            const isNow = i === spec.tempReadings.length - 1;
            return <span key={i} className={`range-marker${bad ? ' bad' : ''}${isNow ? ' now' : ''}`}
              style={{ left: `${pct}%` }} title={`${r.temp}°C — ${r.note}${bad ? ' (EXCURSION)' : ''}${isNow ? ' · latest' : ''}`} />;
          })}
        </div>
        <div className="range-labels"><span>0°C</span><span className="safe">2°C safe</span><span className="safe">8°C safe</span><span>14°C</span></div>
      </div>
      <div className="small muted">{spec.tempReadings.length ? `Latest: ${spec.tempReadings[spec.tempReadings.length-1].temp}°C · ` : ''}{spec.tempReadings.map(r => `${r.temp}°C`).join(' · ')} — {spec.tempReadings.length} reading(s){spec.excursion ? ' · ⚠ excursion state: crimson marker' : ' · all within 2–8°C safe band'}</div>

      {/* ---- contextual actions ---- */}
      {!spec.preSealConfirmed && spec.status==='COLLECTED' && (
        <div className="action-box"><h4>Confirm pre-seal check (PHC collector — recollected tube)</h4>
          <p>Before sealing/dispatch: volume collected (mL, ≥ {D.MIN_VOLUME_ML[spec.testType]} required) with a conditioned cold pack. Try too little — it is refused here instead of wasting the journey.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.confirmPreSeal(spec.id, preSealVol));}}>
            <label className="field"><span>Volume (mL)</span><input type="number" step="0.5" value={preSealVol} onChange={e=>setPreSealVol(e.target.value)} required/></label>
            <button className="btn btn-teal" type="submit">Confirm check &amp; seal</button>
          </form></div>
      )}
      {(spec.status==='COLLECTED' || spec.status==='WITH_COURIER') && spec.handoffStage===0 && spec.preSealConfirmed && (
        <div className="action-box"><h4>Hand off to {spec.status==='COLLECTED' ? 'courier' : 'lab'} (TOTP)</h4>
          <p>Generates a 6-digit TOTP (HMAC, 30-second window ±1 for clock drift). Read it to the receiver verbally — no network or SMS needed; their device recomputes the same code locally and it expires.</p>
          <button className="btn btn-teal btn-sm" onClick={() => act(() => S.issueOtp(spec.id))}>Issue handoff TOTP</button></div>
      )}
      {otpSession && spec.pendingOtpHash && (
        <div className="action-box" style={{borderColor:'#7c4a03',background:'#fdf8ec'}}><h4>Your one-time OTP — read this to the receiver</h4>
          <span className="big-otp">{otpSession.otp}</span>
          <p className="small">Stage {spec.handoffStage===1?'PHC → Courier':'Courier → Lab'}. Switch role to the receiver, keep this tab open, and enter it there. (Demo shortcut: the code is shown on this device; in the field it travels by voice. Reloading before handoff loses the displayed code — re-issue.)</p></div>
      )}
      {spec.pendingOtpHash && spec.handoffStage>0 && (
        <div className="action-box"><h4>Accept handoff (stage {spec.handoffStage}: {spec.handoffStage===1?'PHC → Courier':'Courier → Lab'})</h4>
          <p>Enter the OTP the sender read to you. {spec.handoffStage===1 ? 'Requires Courier role.' : 'Requires Lab Technician role.'} Wrong codes are refused and written to the ledger.</p>
          {scanOk && <div className="msg ok" data-testid="qr-verified-badge" style={{marginTop:0}}>✓ QR verified locally: {scanOk.payload.id} · stage {scanOk.payload.st} · signature valid · fresh counter. Now enter the spoken TOTP to complete custody.</div>}
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.acceptOtp(spec.id, otpInput)); setOtpInput(''); setScanOk(null);}}>
            <label className="field"><span>6-digit OTP</span><input inputMode="numeric" value={otpInput} onChange={e=>setOtpInput(e.target.value)} placeholder="e.g. 482915" required/></label>
            <button className="btn btn-teal" type="submit">Verify &amp; accept custody</button>
            <button type="button" className="btn btn-outline" data-testid="scan-qr-btn" onClick={() => setScanOpen(true)}>📷 Scan QR / Paste Payload</button>
          </form>
          <ScannerModal open={scanOpen} expectedStage={spec.handoffStage} signKey={S.auth?.secretHex} onClose={() => setScanOpen(false)}
            onVerified={(text, a) => { if (a.payload.id !== spec.id && onSelectSpecimen) onSelectSpecimen(a.payload.id); setScanOk(a); }} /></div>
      )}
      {spec.status==='WITH_COURIER' && (
        <div className="action-box"><h4>Record transit temperature reading (Courier)</h4>
          <p>One manual reading while the cold box is in transit. A reading outside 2–8°C flags the specimen permanently.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.recordTemp(spec.id, tempInput));}}>
            <label className="field"><span>Transit temperature °C</span><input type="number" step="0.1" value={tempInput} onChange={e=>setTempInput(e.target.value)} required/></label>
            <button className="btn btn-outline" type="submit">Record transit reading</button>
          </form></div>
      )}
      {spec.status==='RECEIVED' && (
        <div className="action-box" data-testid="arrival-temp-check"><h4><IconThermo size={17}/> Arrival Temperature Check (Lab Technician)</h4>
          <p>Manual check on receipt — no live sensor stream. Enter the measured °C: <strong>2–8°C</strong> passes; <strong>below 2°C or above 8°C</strong> is a cold-chain excursion and permanently flags the specimen.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.recordTemp(spec.id, tempInput));}}>
            <label className="field"><span>Arrival temperature (°C)</span><input type="number" step="0.1" value={tempInput} onChange={e=>setTempInput(e.target.value)} aria-describedby="arrival-verdict" required/></label>
            <span id="arrival-verdict" data-testid="arrival-temp-verdict" className={`status ${!arrivalEntered ? '' : arrivalPass ? 'AUTHORISED' : 'REJECTED'}`} style={{padding:'10px 14px'}}>
              {!arrivalEntered ? 'Enter a temperature' : arrivalPass ? `✓ Pass — ${arrivalTemp}°C within 2–8°C` : `✗ Cold-Chain Excursion / Fail — ${arrivalTemp}°C outside 2–8°C`}
            </span>
            <button className="btn btn-teal" type="submit">Record arrival temperature</button>
          </form></div>
      )}
      {spec.status==='WITH_COURIER' && (
        <div className="action-box"><h4>Report delay / breach (Courier)</h4>
          <p>Breakdown, flooded road, cold-box trouble — report it into the chain so the lab and MO see expected-vs-actual movement. A landmark/GPS note is context only; the next TOTP handoff remains the custody proof.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.reportDelay(spec.id, { reason: delayReason, landmark })); setLandmark('');}}>
            <label className="field"><span>Reason</span><select value={delayReason} onChange={e=>setDelayReason(e.target.value)}>{D.DELAY_REASONS.map(r=><option key={r}>{r}</option>)}</select></label>
            <label className="field"><span>Landmark (optional, context only)</span><input value={landmark} onChange={e=>setLandmark(e.target.value)} placeholder="e.g. near Kusumpur bridge"/></label>
            <button className="btn btn-outline" type="submit">Report delay</button>
          </form>
          {spec.delays?.length > 0 && <p className="small" style={{marginTop:8}}>{spec.delays.map(d=>`${d.reason}${d.landmark?` near ${d.landmark}`:''} (${fmt(d.t)})`).join(' · ')}</p>}
        </div>
      )}
      {spec.status==='RECEIVED' && (
        <div className="action-box"><h4>Lab QC — accept or reject (Lab Technician)</h4>
          <p>Check volume ({spec.volumeMl ?? '?'}mL collected), seal {spec.sealIntact ? 'intact' : 'BROKEN'}, temperature history{spec.excursion ? ' — ⚠ excursion on record' : ''}. Rejecting is terminal for this barcode: no testing, no authorisation, no report — recollection will be ordered by the MO.</p>
          <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'flex-end'}}>
            <button className="btn btn-teal" onClick={() => act(() => S.qcAccept(spec.id))}>QC accept → testing</button>
            <label className="field" style={{margin:0,flex:1,minWidth:200}}><span>Rejection reason</span>
              <select value={qcReason} onChange={e=>setQcReason(e.target.value)}>{D.QC_REJECT_REASONS.map(r=><option key={r}>{r}</option>)}</select></label>
            <button className="btn btn-red" onClick={() => act(() => S.qcReject(spec.id, qcReason))}>QC reject specimen</button>
          </div></div>
      )}
      {spec.status==='REJECTED' && (
        <div className="qc-lock-card" data-testid="qc-lock-card">
          <div className="qc-lock-head">
            <strong>✗ REJECTED at QC — {spec.qc?.reason}</strong>
            <span className="locked-pill">🔒 Authorise Report: LOCKED</span>
          </div>
          <div className="small" style={{color:'#7F1D1D'}}>
            Lab Technician: {spec.qc?.by} · {fmt(spec.qc?.at)} · This barcode is terminal — structurally not “completed / tested / authorised”, ever.
            The Supervising Clinician orders recollection (new linked tube) below; patient verification on this barcode refuses any report.
          </div>
        </div>)}
      {spec.status==='QC_ACCEPTED' && (
        <div className="action-box"><h4>Enter &amp; lock result (Lab Technician)</h4>
          <p>Locking is irreversible: the result is hashed into the chain. Afterwards only the pathologist can authorise — nobody can edit.</p>
          <form onSubmit={e=>{e.preventDefault(); act(()=>S.enterResult(spec.id, resultInput)); setResultInput('');}}>
            <label className="field"><span>Result (with units / reference note)</span>
              <textarea rows={3} value={resultInput} onChange={e=>setResultInput(e.target.value)} placeholder="e.g. Hb 12.1 g/dL — within reference range" required/></label>
            <button className="btn btn-teal" type="submit">Lock result</button>
          </form></div>
      )}
      {spec.status==='RESULT_LOCKED' && (
        <div className="action-box"><h4>Result locked — awaiting authorisation</h4>
          <p style={{color:'var(--ink)',fontSize:15}}>{spec.result}</p>
          <p className="small">Lock hash <span className="hash-mono">{shortHash(spec.resultHash,14)}</span>. Only the Authorising Pathologist role can release this report.</p>
          <label className="field" style={{maxWidth:240}}><span>Pathologist 2FA TOTP code (server-verified on sync)</span>
            <input data-testid="path-2fa-input" inputMode="numeric" value={twoFa} onChange={e => setTwoFa(e.target.value)} placeholder="6-digit code" /></label>
          <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
            <button className="btn btn-teal" onClick={() => act(() => S.authorise(spec.id, twoFa))}>Authorise report (Pathologist)</button>
            <button className="btn btn-outline" onClick={() => act(() => S.quarantine(spec.id, 'integrity concern at review'))}>Quarantine instead</button>
          </div></div>
      )}
      {spec.status==='AUTHORISED' && <div className="msg ok" style={{marginTop:14}}>✓ Report authorised by {spec.authorisedBy} · {fmt(spec.authorisedAt)}. Patients can verify it in the “Patient verification” tab. Locked result: “{spec.result}”</div>}
      {spec.status==='QUARANTINED' && <div className="msg err" style={{marginTop:14}}>Quarantined for recollection — this specimen must never produce a report. The decision is permanent in the ledger.</div>}
      {(S.state.role==='supervisor') && (
        <div className="action-box" style={{borderColor:'#274156',background:'#f2f6fa'}}><h4>Supervising Clinician — exception handling</h4>
          <p>Requires the Supervising Clinician / MO role. <strong>Recollection</strong> (rejected/quarantined/excursion only) voids this tube's journey and creates a NEW linked barcode the PHC must pre-seal-check. <strong>Reassignment</strong> moves a live specimen to another lab/courier.</p>
          <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'flex-end'}}>
            <button className="btn btn-teal" onClick={() => act(() => S.orderRecollection(spec.id))}>Order recollection (new tube)</button>
            <label className="field" style={{margin:0}}><span>Reassign to lab</span><select value={reLab} onChange={e=>setReLab(e.target.value)}>{D.LABS.map(l=><option key={l}>{l}</option>)}</select></label>
            <label className="field" style={{margin:0}}><span>Or new courier name</span><input value={reCourier} onChange={e=>setReCourier(e.target.value)} placeholder="e.g. Suresh (rider 2)"/></label>
            <button className="btn btn-outline" onClick={() => act(() => S.reassign(spec.id, { toLab: reLab, toCourier: reCourier }))}>Reassign</button>
          </div></div>
      )}
      {['COLLECTED','WITH_COURIER','RECEIVED','QC_ACCEPTED'].includes(spec.status) && (
        <div style={{marginTop:14}}><button className="btn btn-outline btn-sm" onClick={() => act(() => S.quarantine(spec.id, spec.excursion ? 'cold-chain excursion' : 'damaged/leaking tube'))}>Quarantine specimen</button></div>
      )}

      <h4 style={{margin:'20px 0 2px'}}>Custody timeline</h4>
      <ul className="timeline">
        {events.map(ev => <li key={ev.seq}><span className="ev">{ev.type.replace(/_/g,' ')}</span> — {ev.payload}
          <div className="meta">{fmt(ev.ts)} · {ev.actor} ({D.ROLES[ev.role]?.label}) · seq {ev.seq} · <span className="hash-mono">{shortHash(ev.hash,8)}</span> · {ev.sync}</div></li>)}
      </ul>
    </div>
  );
}

function PatientHandoutSlip({ handout, onClose }) {
  const [copied, setCopied] = useState(false);
  if (!handout) return null;
  const text = `sample_setu · Track My Sample\nPID: ${handout.pid}\nBarcode: ${handout.barcode}\nOpen Track My Sample and enter both codes — no password needed.`;
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setCopied('failed'); setTimeout(() => setCopied(false), 2000); }
  };
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Patient handout slip">
      <div className="modal-card handout-card" id="handout-slip" data-testid="handout-slip">
        <div className="print-head">sample_setu · Patient Handout Slip</div>
        {handout.name && <div className="handout-name">{handout.name}</div>}
        <div className="handout-row"><span>PID</span><strong className="hash-mono" data-testid="handout-pid">{handout.pid}</strong></div>
        <div className="handout-row"><span>Barcode</span><strong className="hash-mono" data-testid="handout-barcode">{handout.barcode}</strong></div>
        <div className="handout-barcode"><RealBarcode text={handout.barcode} height={48}/></div>
        <div className="handout-row"><span>Test Type</span><strong>{handout.testType}</strong></div>
        <div className="handout-row"><span>Facility</span><strong>{handout.phc}</strong></div>
        <p className="small muted">Keep this slip. On the public <strong>Track My Sample</strong> screen enter the PID and barcode to see status or the authorised report — no password, no phone app, and never a report for a rejected tube.</p>
        <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
          <button className="btn btn-teal btn-sm" type="button" data-testid="handout-copy" onClick={copy}>{copied === true ? '✓ Copied' : copied === 'failed' ? 'Copy failed' : '⧉ Copy slip'}</button>
          <button className="btn btn-outline btn-sm" type="button" data-testid="handout-print" onClick={() => window.print()}>🖨 Print slip</button>
          <button className="btn btn-outline btn-sm" type="button" data-testid="handout-close" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
