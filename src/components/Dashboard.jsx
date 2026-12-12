import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Logo, RealBarcode, RealQR, IconWifiOff, IconThermo } from './art.jsx';
import { qrPayloadFor, dispatchQrPayloadFor, nextHandoffStage, assessQrPayload } from '../lib/codes.js';
import { ScannerModal, PrintLabelModal, JudgeGuide } from './tools.jsx';
import { DemoDrawer } from './AuthScreen.jsx';
import { useStore, DEMO_LOGIN, SERVER_ROLE, demoModeFromClient } from '../lib/store.jsx';
import * as D from '../lib/domain.js';
import { shortHash } from '../lib/sha256.js';
import { apiUrl } from '../lib/api.js';

const ROLE_LABELS = {
  PHC_STAFF: 'PHC Nurse / Collection Staff',
  COURIER: 'Courier',
  LAB_TECH: 'Lab Technician',
  PATHOLOGIST: 'Authorising Pathologist',
  SUPERVISOR_MO: 'Supervising Clinician / MO',
  DISTRICT_ADMIN: 'District Admin / Auditor',
};
const LAB_QUEUES = [
  { key: 'incoming', label: 'Incoming (Transit)', statuses: ['WITH_COURIER'] },
  { key: 'bench', label: 'QC Bench', statuses: ['RECEIVED'] },
  { key: 'results', label: 'Result Entry', statuses: ['QC_ACCEPTED'] },
  { key: 'signoff', label: 'Pathologist Sign-off', statuses: ['RESULT_LOCKED'] },
  { key: 'done', label: 'Completed / Rejected', statuses: ['AUTHORISED', 'REJECTED', 'QUARANTINED'] },
];
const PROFILE_TIER = {
  PHC_STAFF: 'Field', COURIER: 'Field', LAB_TECH: 'Verification',
  PATHOLOGIST: 'Verification', SUPERVISOR_MO: 'Oversight', DISTRICT_ADMIN: 'Oversight',
};
const qrFor = (spec, ledger, signKey = null) => qrPayloadFor({ id: spec.id, patCode: spec.patCode, stage: nextHandoffStage(spec), counter: spec.pendingOtpCounter ?? D.totpCounter(), prevHash: ledger.length ? ledger[ledger.length-1].hash : D.GENESIS, signKey });
const tempBandFor = spec => {
  const w = D.tempWindowFor(spec?.testType);
  return w.maxC <= 0
    ? `${w.minC}–${w.maxC}°C frozen`
    : w.doNotRefrigerate
      ? `${w.minC}–${w.maxC}°C ambient (do not refrigerate)`
      : `${w.minC}–${w.maxC}°C`;
};
const dispatchQrFor = (spec, { ledger = [], signKey = null, dispatcher = '', ids = null, pkgId = null, dispatchTs = null } = {}) => dispatchQrPayloadFor({
  pkgId, ids: ids || [spec.id], stage: nextHandoffStage(spec),
  dispatcher, fromFacility: spec.phc, toLab: spec.assignedLab,
  expectedCourier: spec.courier || null,
  dispatchTs: dispatchTs || spec.dispatchedAt || new Date().toISOString(),
  tempBand: tempBandFor(spec),
  prevHash: ledger.length ? ledger[ledger.length - 1].hash : D.GENESIS,
  signKey,
});
const fmt = ts => new Date(ts).toLocaleString(undefined, { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' });
const BLOOD_GROUPS = ['Unknown', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const emptyPatientForm = () => ({
  name:'', age:'', dob:'', sex:'', phone:'', familyPhone:'', useFamilyPhone:false,
  village:'', bloodGroup:'Unknown', abhaId:'', preferredLanguage:'', noticePreference:'', guardianName:'', consent:false,
});
const last4 = v => String(v || '').replace(/\D/g, '').slice(-4);
/** CR-08: non-blocking amber note when a catalog facility's registration is lapsed/unclear. */
function facilityRegistrationNote(name) {
  const f = D.REFERENCE_FACILITIES.find(x => x.facility_name === name);
  if (!f) return null;
  const status = String(f.registration_status || '');
  if (/^lapsed/i.test(status)) return `Facility registration: Lapsed${/\((.+)\)/.exec(status)?.[1] ? ` (${/\((.+)\)/.exec(status)[1]})` : ''} — verify renewal`;
  if (/^unclear|pending/i.test(status)) return 'Facility registration: Unclear / pending — verify before dispatch';
  return null;
}
const patientMeta = p => {
  if (!p) return '';
  const bits = [];
  if (p.age || p.sex) bits.push(`${p.age || '—'}${p.sex || ''}`);
  if (p.village) bits.push(p.village);
  const phone4 = last4(p.phone);
  bits.push(phone4 ? `••••${phone4}` : '••••----');
  return bits.join(' • ');
};
/** Stage 3 rich details: source token, minor/guardian, language/notice, ABHA. */
const patientRichMeta = (p, { includeReference = false } = {}) => {
  if (!p) return [];
  const bits = [];
  if (p.sourceToken) bits.push(p.sourceToken);
  const age = Number(p.age);
  if (p.minorStatus === 'Minor' || (Number.isFinite(age) && age < 18 && p.minorStatus !== 'Adult')) {
    bits.push(`Minor${p.guardianName ? ` · Guardian: ${p.guardianName}` : ''}`);
  }
  if (p.preferredLanguage) bits.push(p.preferredLanguage);
  if (p.noticePreference) bits.push(p.noticePreference);
  if (p.abhaStatus) bits.push(`ABHA Status: ${p.abhaStatus}`);
  if (includeReference && p.referenceSeed) bits.push('Reference facility panel');
  return bits;
};

/** CLSI CR-15 pseudonymous second identifier (never the patient name). */
const patientSecondId = p => {
  if (!p) return 'second identifier not cached';
  const ageSex = [p.age, p.sex].filter(Boolean).join('');
  const phone4 = last4(p.phone);
  return [ageSex || null, phone4 ? `••••${phone4}` : null].filter(Boolean).join(' / ') || 'label + PAT';
};

/** Auditor ledger/list redaction for sensitive/HIV test names (CR-06). */
const SENSITIVE_TEST_NAMES = Array.from(new Set([
  ...D.REFERENCE_TESTS.filter(t => D.sensitiveCategoryFor(t.test_id)).map(t => t.test_name),
  ...['Sputum AFB'].filter(n => D.sensitiveCategoryFor(n)),
].filter(Boolean))).sort((a, b) => b.length - a.length);
const ALL_TEST_NAMES = Array.from(new Set([
  ...D.REFERENCE_TESTS.map(t => t.test_name),
  'Complete Blood Count', 'Malaria Smear + RDT', 'Sputum AFB', 'Serum Biochemistry', 'Dengue NS1 Antigen',
].filter(Boolean))).sort((a, b) => b.length - a.length);
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function redactPayloadForRole(payload, role) {
  const roleKey = D.normalizeViewRole(role);
  let out = String(payload ?? '');
  const replaceAll = (names, label) => {
    for (const name of names) {
      if (name && out.toLowerCase().includes(name.toLowerCase())) {
        out = out.replace(new RegExp(escapeRe(name), 'gi'), label);
      }
    }
  };
  if (roleKey === 'courier') replaceAll(ALL_TEST_NAMES, 'Sealed Specimen Package');
  else if (roleKey === 'auditor') replaceAll(SENSITIVE_TEST_NAMES, 'Protected Test Category (HIV/AIDS Act)');
  return out;
}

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
  const [cForm, setCForm] = useState({ patCode:'', testType:D.TEST_TYPES[0], phc:S.auth?.user?.facility_id || D.PHCS[0], packTemp:'4.0', sealIntact:false, coldPackOk:false, volumeMl:'4', assignedLab:D.LABS[0], recollectionOf:'', hivConsent:false });
  const [clsiIdConfirmed, setClsiIdConfirmed] = useState(true);
  const [collectedResult, setCollectedResult] = useState(null);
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
  const [showProfile, setShowProfile] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [demoMode, setDemoMode] = useState(demoModeFromClient);
  const [labQueue, setLabQueue] = useState('incoming');
  const [quickReceive, setQuickReceive] = useState({ code: '', otp: '' });
  const [quickScanOpen, setQuickScanOpen] = useState(false);
  const [lastSync, setLastSync] = useState(null);
  const [registeredLabs, setRegisteredLabs] = useState([]);
  const [bagIds, setBagIds] = useState([]);
  const [bagPacket, setBagPacket] = useState(null);
  const [courierScanOpen, setCourierScanOpen] = useState(false);
  const [courierScanResult, setCourierScanResult] = useState(null);
  const [courierTemp, setCourierTemp] = useState('4.5');
  const [courierDelay, setCourierDelay] = useState(D.DELAY_REASONS[0]);

  // Route each signed-in staff member to their natural default workspace.
  useEffect(() => {
    const r = S.auth?.user?.role;
    if (!r) return;
    setTab(r === 'PHC_STAFF' ? 'collect'
      : (r === 'SUPERVISOR_MO' || r === 'DISTRICT_ADMIN') ? 'oversight'
      : 'specimens');
  }, [S.auth?.user?.role]);

  // Server DEMO_MODE=true also reveals the role switcher; otherwise opt in
  // explicitly with ?demo=1.
  useEffect(() => {
    if (demoMode) return;
    let alive = true;
    fetch(apiUrl('/api/system/status'), { signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined })
      .then(r => r.ok ? r.json() : null)
      .then(body => { if (alive && body?.demoMode === true) setDemoMode(true); })
      .catch(() => { /* default stays hidden */ });
    return () => { alive = false; };
  }, []);

  const authUser = S.auth?.user;
  const effectiveRole = authUser?.role || SERVER_ROLE[state.role] || 'PHC_STAFF';
  const roleLabel = ROLE_LABELS[effectiveRole] || D.ROLES[state.role].label;
  const facility = authUser?.facility_id || D.ROLES[state.role].home;
  const isOversightRole = ['SUPERVISOR_MO', 'DISTRICT_ADMIN'].includes(effectiveRole);
  const isLabRole = ['labtech', 'pathologist'].includes(state.role);

  useEffect(() => {
    if (effectiveRole === 'PATHOLOGIST') setLabQueue('signoff');
    else if (effectiveRole === 'LAB_TECH') setLabQueue('incoming');
  }, [effectiveRole]);

  // Registered LAB facilities (real DB), merged with the reference lab list.
  useEffect(() => {
    let alive = true;
    fetch(apiUrl('/api/facilities'), { signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined })
      .then(r => r.ok ? r.json() : null)
      .then(body => { if (alive && Array.isArray(body?.facilities)) setRegisteredLabs(body.facilities.filter(f => /lab/i.test(f.facility_type || '')).map(f => f.facility_name)); })
      .catch(() => { /* offline → reference labs only */ });
    return () => { alive = false; };
  }, []);

  // Live projection hydration: SSE updates + 8s polling fallback in production.
  useEffect(() => {
    if (!S.auth?.token || !state.online || demoMode || !(isLabRole || effectiveRole === 'COURIER')) return undefined;
    let alive = true;
    let es = null;
    const refresh = async () => {
      const r = await S.refreshSpecimens();
      if (alive && r?.ok) setLastSync(new Date().toISOString());
    };
    void refresh();
    const timer = setInterval(refresh, 8000);
    try {
      es = new EventSource(apiUrl(`/api/events/stream?token=${encodeURIComponent(S.auth.token)}`));
      es.addEventListener('update', refresh);
    } catch { es = null; }
    return () => { alive = false; clearInterval(timer); es?.close(); };
  }, [S.auth?.token, state.online, demoMode, isLabRole, effectiveRole]);

  // Existing patients come only from real enrolled records (server feed or the
  // local intake cache). Raw specimen ledger rows are pseudonymous history and
  // must never masquerade as selectable patients in the intake dropdown.
  const canSeeFullName = ['collector','supervisor','auditor'].includes(state.role);
  const knownPatients = useMemo(() => {
    const map = new Map();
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
        abhaStatus: p.abhaStatus || prev.abhaStatus || '',
        sourceToken: p.sourceToken || prev.sourceToken || '',
        minorStatus: p.minorStatus || prev.minorStatus || '',
        guardianName: p.guardianName || prev.guardianName || '',
        preferredLanguage: p.preferredLanguage || prev.preferredLanguage || '',
        noticePreference: p.noticePreference || prev.noticePreference || '',
        homeFacility: p.homeFacility || prev.homeFacility || '',
        facility: p.facility || prev.facility || '', createdAt: p.createdAt || prev.createdAt,
        updatedAt: p.updatedAt || prev.updatedAt, lastUsedAt: p.lastUsedAt,
        referenceSeed: p.referenceSeed === true,
        piiStored: p.piiStored, syncState: p.syncState,
        ref: prev.ref || `${p.facility || 'PHC'} · ${p.referenceSeed ? 'reference panel' : p.piiStored ? 'PII encrypted' : 'queued locally'}`,
        source: p.referenceSeed ? 'facility' : 'registry',
      });
    }
    return Array.from(map.values());
  }, [S.patients]);
  const patientMatches = useMemo(() => {
    const q = patientQuery.trim().toLowerCase();
    if (!q) return knownPatients.slice(0, 20);
    const qDigits = q.replace(/\D/g, '');
    return knownPatients.filter(p => {
      const nm = String((canSeeFullName ? p.name : p.maskedName) || '').toLowerCase();
      return p.code.toLowerCase().includes(q)
        || String(p.sourceToken || '').toLowerCase().includes(q)
        || String(p.preferredLanguage || '').toLowerCase().includes(q)
        || String(p.noticePreference || '').toLowerCase().includes(q)
        || nm.includes(q)
        || String(p.village || '').toLowerCase().includes(q)
        || (qDigits.length > 0 && last4(p.phone).includes(qDigits.slice(-4)))
        || String(p.ref || '').toLowerCase().includes(q);
    }).slice(0, 20);
  }, [knownPatients, patientQuery, canSeeFullName]);
  const selectedPatient = knownPatients.find(p => p.code === cForm.patCode);
  const selectedRule = D.lookupTestRule(cForm.testType);
  const selectedWindow = D.tempWindowFor(cForm.testType);
  const selectedMinVolume = D.minVolumeFor(cForm.testType, selectedPatient?.age);
  const selectedPatientAge = Number(selectedPatient?.age);
  const isMinorPatient = Number.isFinite(selectedPatientAge) && selectedPatientAge < 18;
  const selectedSensitivity = D.sensitiveCategoryFor(cForm.testType);
  const requiresSpecificConsent = selectedSensitivity === 'HIV' || selectedSensitivity === 'STI';
  const collectedSpecimen = collectedResult ? (state.specimens.find(s => s.id === collectedResult.id) || collectedResult) : null;
  const tempGuideLabel = selectedWindow.maxC <= 0
    ? `${selectedWindow.minC}–${selectedWindow.maxC}°C Frozen`
    : selectedWindow.doNotRefrigerate
      ? `${selectedWindow.minC}–${selectedWindow.maxC}°C ${selectedWindow.maxC >= 30 ? 'Dry Ambient' : 'Ambient'} — DO NOT Refrigerate`
      : selectedWindow.minC === 2 && selectedWindow.maxC === 8
        ? '2–8°C Cold Box'
        : `${selectedWindow.minC}–${selectedWindow.maxC}°C Controlled Transport`;
  const packTempValue = Number(cForm.packTemp);
  const prepVolumeOk = Number.isFinite(selectedMinVolume) && Number(cForm.volumeMl) >= selectedMinVolume;
  const prepTempOk = Number.isFinite(packTempValue) && packTempValue >= selectedWindow.minC && packTempValue <= selectedWindow.maxC && !(selectedWindow.maxC >= 0 && selectedWindow.doNotRefrigerate && packTempValue <= 8);
  const prepSealsOk = cForm.sealIntact && cForm.coldPackOk;
  const facilityOptions = useMemo(() => Array.from(new Set([
    ...D.PHCS,
    S.auth?.user?.facility_id,
    ...D.REFERENCE_FACILITIES.map(f => f.facility_name),
  ].filter(Boolean))), [S.auth?.user?.facility_id]);
  const labOptions = useMemo(() => Array.from(new Set([
    ...D.LABS,
    ...registeredLabs,
    ...D.REFERENCE_FACILITIES.filter(f => /lab/i.test(f.facility_type)).map(f => f.facility_name),
    S.auth?.user?.facility_id,
  ].filter(Boolean))), [S.auth?.user?.facility_id, registeredLabs]);
  const commonTestNames = [
    ...D.TEST_TYPES,
    'Blood Culture and Sensitivity',
    'HIV-1 Early Infant Diagnosis (DBS)',
    'Prothrombin Time and INR',
  ];
  const otherReferenceTests = D.REFERENCE_TESTS.filter(t => !commonTestNames.includes(t.test_name));
  useEffect(() => {
    const f = S.auth?.user?.facility_id;
    if (f) setCForm(x => ({ ...x, phc: f }));
  }, [S.auth?.user?.facility_id]);
  const npAgeFromDob = npForm.dob ? Math.floor((Date.now() - new Date(npForm.dob).getTime()) / (365.25 * 24 * 3600 * 1000)) : NaN;
  const npAgeValue = npForm.age ? Number(npForm.age) : npAgeFromDob;
  const npIsMinor = Number.isFinite(npAgeValue) && npAgeValue < 18;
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
    const ageFromDob = npForm.dob ? Math.floor((Date.now() - new Date(npForm.dob).getTime()) / (365.25 * 24 * 3600 * 1000)) : NaN;
    const patientAge = npForm.age ? Number(npForm.age) : ageFromDob;
    const minor = Number.isFinite(patientAge) && patientAge < 18;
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
    if (minor && !npForm.guardianName.trim()) { S.setMsg({ kind:'err', text:'Enter the parent / guardian name for a minor patient.' }); return; }
    if (!npForm.consent) { S.setMsg({ kind:'err', text:'Record patient consent before creating the PAT token.' }); return; }
    const rec = await S.createPatient({
      name, age:npForm.age, dob:npForm.dob, sex:npForm.sex, phone:npForm.phone,
      familyOrAshaPhone: npForm.useFamilyPhone ? npForm.familyPhone : '',
      village:npForm.village, bloodGroup:npForm.bloodGroup || 'Unknown', abhaId:abha,
      preferredLanguage: npForm.preferredLanguage, noticePreference: npForm.noticePreference,
      guardianName: minor ? npForm.guardianName.trim() : '',
      consent:npForm.consent,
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
  const canCollect = ['collector','supervisor','auditor'].includes(state.role);
  const canLab = ['collector','labtech','pathologist','supervisor','auditor'].includes(state.role);
  let tabs;
  if (demoMode) {
    tabs = [
      ...(effectiveRole === 'PHC_STAFF' ? [['collect','Collect Sample']] : []),
      ['specimens','Specimens'],
      ...(isOversightRole || showOps ? [['oversight','Exceptions & Approvals']] : []),
      ['ledger','Hash Ledger'],
      ['verify','Patient Verification'],
    ];
  } else if (effectiveRole === 'PHC_STAFF') {
    tabs = [['collect','Collect Sample'], ['specimens','Specimens'], ['verify','Patient Verification']];
    if (showOps) tabs.push(['ledger','Hash Ledger'], ['oversight','Advanced / Ops']);
  } else if (effectiveRole === 'COURIER') {
    tabs = [['specimens','Specimens']];
    if (showOps) tabs.push(['ledger','Hash Ledger'], ['oversight','Advanced / Ops']);
  } else if (['LAB_TECH','PATHOLOGIST'].includes(effectiveRole)) {
    tabs = [['specimens','Specimens'], ['verify','Patient Verification']];
    if (showOps) tabs.push(['ledger','Hash Ledger'], ['oversight','Advanced / Ops']);
  } else {
    tabs = [['oversight','Exceptions & Approvals'], ['specimens','Specimens'], ['verify','Patient Verification']];
    if (showOps) tabs.push(['ledger','Hash Ledger']);
  }
  const defaultTab = effectiveRole === 'PHC_STAFF' ? 'collect' : isOversightRole ? 'oversight' : 'specimens';

  const act = (fn) => { try { fn(); } catch { /* message already shown */ } };

  const totalSpecimens = state.specimens.length;
  const withCourier = state.specimens.filter(s => s.status === 'WITH_COURIER').length;
  const rejected = state.specimens.filter(s => s.status === 'REJECTED').length;
  const excursions = state.specimens.filter(s => s.excursion).length;
  const stats = effectiveRole === 'COURIER'
    ? [['In transit', withCourier], ['Pending sync', pending], ['Delivered', state.specimens.filter(s => s.receivedAt).length], ['Delay reports', state.specimens.reduce((n, s) => n + (s.delays?.length || 0), 0)]]
    : ['LAB_TECH', 'PATHOLOGIST'].includes(effectiveRole)
      ? [['Received', state.specimens.filter(s => s.receivedAt).length], ['Awaiting QC', state.specimens.filter(s => s.status === 'RECEIVED').length], ['Awaiting authorisation', state.specimens.filter(s => s.status === 'RESULT_LOCKED').length], ['Authorised', state.specimens.filter(s => s.status === 'AUTHORISED').length]]
      : [['Specimens', totalSpecimens], ['Pending sync', pending], ['QC rejected', rejected], ['Cold-chain flags', excursions]];
  const pageTitle = tabs.find(([k]) => k === tab)?.[1] || 'Workspace';
  const toggleOps = () => {
    const next = !showOps;
    setShowOps(next);
    if (next) setTab('oversight');
    else if ((tab === 'oversight' && !isOversightRole) || (tab === 'ledger' && !demoMode)) setTab(defaultTab);
  };

  const bagCandidates = state.specimens.filter(s => s.status === 'COLLECTED');
  const courierActive = state.specimens.filter(s => ['COLLECTED', 'WITH_COURIER'].includes(s.status));
  const courierFocus = courierActive.find(s => s.id === selectedId) || courierActive[0] || null;
  const labQueueDef = LAB_QUEUES.find(q => q.key === labQueue) || LAB_QUEUES[0];
  const labQueueItems = state.specimens.filter(s => labQueueDef.statuses.includes(s.status));
  const labQueueCounts = Object.fromEntries(LAB_QUEUES.map(q => [q.key, state.specimens.filter(s => q.statuses.includes(s.status)).length]));
  const listSpecimens = isLabRole ? labQueueItems : state.specimens.filter(s => filter === 'ALL' || s.status === filter);
  const detailSpec = isLabRole
    ? (labQueueItems.find(s => s.id === selectedId) || labQueueItems[0] || null)
    : spec;
  const quickReceiveSubmit = async (e) => {
    e.preventDefault();
    const id = quickReceive.code.trim().toUpperCase();
    const target = state.specimens.find(s => s.id === id);
    if (!id) { S.setMsg({ kind: 'err', text: 'Enter the tube barcode (BC-...).' }); return; }
    if (!target) { S.setMsg({ kind: 'err', text: `Tube ${id} is not loaded yet — tap Refresh or Sync.` }); return; }
    if (target.status !== 'WITH_COURIER') { S.setMsg({ kind: 'err', text: `${id} is ${target.status}, not in transit.` }); return; }
    try {
      await S.acceptOtp(id, quickReceive.otp, null);
      setQuickReceive({ code: '', otp: '' });
    } catch { /* message already shown */ }
  };

  // Keep the lab workbench useful after a status transition: follow the
  // selected specimen into whichever queue now owns it.
  useEffect(() => {
    if (!isLabRole) return;
    const selected = state.specimens.find(s => s.id === selectedId);
    if (!selected || labQueueDef.statuses.includes(selected.status)) return;
    const nextQueue = LAB_QUEUES.find(q => q.statuses.includes(selected.status));
    if (nextQueue && nextQueue.key !== labQueue) setLabQueue(nextQueue.key);
  }, [isLabRole, labQueue, labQueueDef, selectedId, state.specimens]);
  const toggleBagTube = (id) => {
    const target = bagCandidates.find(s => s.id === id);
    if (!target) return;
    setBagIds(prev => {
      if (prev.includes(id)) return prev.filter(x => x !== id);
      const first = bagCandidates.find(s => s.id === prev[0]);
      if (first && first.assignedLab !== target.assignedLab) {
        S.setMsg({ kind: 'err', text: 'One bag must go to one lab — clear the selection before mixing destinations.' });
        return prev;
      }
      return [...prev, id];
    });
    setBagPacket(null);
  };
  const bundleBagDispatch = () => {
    const selected = bagCandidates.filter(s => bagIds.includes(s.id));
    if (!selected.length) { S.setMsg({ kind: 'err', text: 'Select at least one COLLECTED tube for the bag.' }); return; }
    const labs = new Set(selected.map(s => s.assignedLab));
    if (labs.size > 1) { S.setMsg({ kind: 'err', text: 'Batch bags must share one destination lab.' }); return; }
    const first = selected[0];
    const pkgId = `PKG-${String(Date.now()).slice(-4)}`;
    const bands = new Set(selected.map(tempBandFor));
    const payload = dispatchQrPayloadFor({
      pkgId, ids: selected.map(s => s.id), stage: 1,
      dispatcher: authUser?.name || D.ROLES[state.role].actor,
      fromFacility: first.phc, toLab: first.assignedLab,
      dispatchTs: new Date().toISOString(),
      tempBand: bands.size === 1 ? tempBandFor(first) : 'Mixed (per-tube)',
      prevHash: state.ledger.length ? state.ledger[state.ledger.length - 1].hash : D.GENESIS,
      signKey: S.auth?.routeKeyHex || null,
    });
    setBagPacket({ pkgId, ids: selected.map(s => s.id), payload, lab: first.assignedLab, phc: first.phc });
  };

  return (
    <div className="app-shell" data-testid="app-shell">
      <aside className={`app-sidebar${sidebarOpen ? ' open' : ''}`} data-testid="app-sidebar">
        <div className="app-sidebar-brand">
          <button className="app-brand" type="button" onClick={goHome}><Logo size={26}/> sample_setu</button>
          <div className="facility-pill">
            <strong>{facility}</strong>
            <span className="hash-mono">{authUser?.facility_code || 'No facility code'}</span>
          </div>
        </div>
        <nav className="app-nav" aria-label="Workspace navigation">
          {tabs.map(([k, l]) => (
            <button key={k} type="button" className={`tab app-nav-item${tab === k ? ' active' : ''}`}
              onClick={() => { setTab(k); setSidebarOpen(false); }}>{l}</button>
          ))}
        </nav>
        <div className="app-sidebar-bottom" data-testid="signed-in-bar">
          <div className="app-user">
            <span className="app-user-avatar" aria-hidden="true">
              {String(authUser?.name || authUser?.phone || authUser?.email || D.ROLES[state.role].actor || 'S').trim().charAt(0).toUpperCase()}
            </span>
            <div className="app-user-meta">
              <strong data-testid="signed-in-name" title={authUser?.name || authUser?.email || undefined}>
                {authUser?.name || authUser?.phone || authUser?.email || D.ROLES[state.role].actor}
              </strong>
              <span>{roleLabel}</span>
            </div>
          </div>
          <span className="device-badge" data-testid="device-bound-badge" title={`Bound device: ${S.auth?.deviceId || 'local'}`}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="5" y="10" width="14" height="10" rx="2" />
              <path d="M8 10V7a4 4 0 0 1 8 0v3" />
            </svg>
            <span>Device Bound</span>
            {S.auth?.deviceId && S.auth.deviceId.length > 4 && <span className="device-suffix">· {S.auth.deviceId.slice(-4)}</span>}
          </span>
          {S.auth?.offline && <span className="status COLLECTED">Offline cached session</span>}
          <div className="app-sidebar-actions">
            <button className="btn btn-outline btn-sm sidebar-action-btn" data-testid="profile-btn" onClick={() => setShowProfile(true)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="8" r="3.5" />
                <path d="M5 20c0-3.5 3.1-5.5 7-5.5s7 2 7 5.5" />
              </svg>
              Profile
            </button>
            <button className="btn btn-outline btn-sm sidebar-action-btn sidebar-signout" data-testid="sign-out-btn" onClick={() => S.signOut()}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14 4h5v16h-5" />
                <path d="M10 8l-4 4 4 4" />
                <path d="M6 12h9" />
              </svg>
              Sign Out
            </button>
          </div>
        </div>
      </aside>
      {sidebarOpen && <button className="app-sidebar-backdrop" type="button" aria-label="Close navigation" onClick={() => setSidebarOpen(false)} />}

      <div className="app-main">
        <header className="app-topbar">
          <button className="app-menu-btn" type="button" aria-label="Open navigation" onClick={() => setSidebarOpen(v => !v)}>☰</button>
          <div className="app-page-title">
            <h1>{pageTitle}</h1>
            <span>{roleLabel} · {facility}</span>
          </div>
          <div className="app-top-actions">
            {demoMode ? (
              <button className="online-toggle" onClick={() => S.setOnline(!state.online)} title="Simulate losing/gaining connectivity">
                <span className={`online-dot${state.online?'':' off'}`}/>{state.online ? 'Online' : 'Offline'} — tap to toggle
              </button>
            ) : (
              <span className={`online-pill${state.online ? '' : ' off'}`} data-testid="connectivity-pill">
                <span className={`online-dot${state.online?'':' off'}`}/>{state.online ? 'Online' : 'Offline — Queued'}
              </span>
            )}
            <button className="btn btn-teal btn-sm" disabled={!state.online} onClick={() => act(() => S.sync())}>
              Sync now{pending ? ` (${pending})` : ''}
            </button>
            {demoMode && <button className="btn btn-outline btn-sm" onClick={() => { S.resetDemo(); setSelectedId('BC-00408'); setChainReport(null); }}>Reset demo data</button>}
            <button className={`btn btn-outline btn-sm${showOps ? ' active' : ''}`} data-testid="ops-toggle" aria-expanded={showOps} onClick={toggleOps}>
              ⚙ Advanced / Ops {showOps ? '▲' : '▼'}
            </button>
          </div>
        </header>

        <main className="dash app-workspace">
          {!state.online && <div className="banner offline"><IconWifiOff size={19}/> {demoMode ? 'You are OFFLINE. Work continues locally; toggle Online then Sync to replay queued changes.' : 'Offline — changes are saved on this device and queued for sync.'}</div>}
          {!chain.ok && <div className="banner broken">⚠ LEDGER INTEGRITY FAILURE at seq {chain.atSeq}: {chain.reason}. Contact the District Admin — the audit trail has been altered.</div>}
          {demoMode && chain.ok && state.ledger.length > 0 && <div className="banner ok">✓ Hash chain verified: {chain.count} events, every link intact (head <span className="hash-mono">{shortHash(state.ledger[state.ledger.length-1].hash,12)}</span>)</div>}
          {S.msg && <div className={`msg ${S.msg.kind}`}>{S.msg.text}</div>}

          {demoMode && <JudgeGuide S={S} setTab={setTab} selectSpecimen={(id) => { setSelectedId(id); }} />}

          {demoMode && <div className="dash-flows" data-testid="primary-flows">
            {canCollect && <div className={`flow-card${tab==='collect' ? ' active' : ''}`}>
              <span className="flow-num">1</span>
              <div className="flow-copy">
                <strong>PHC Collect &amp; Dispatch</strong>
                <span className="small muted">Register specimen · pre-seal volume &amp; cold-pack check · <span className="hash-mono">BC-xxxx</span> barcode + offline QR/TOTP</span>
                <div className="flow-actions"><button className="btn btn-teal btn-sm" data-testid="flow-phc" onClick={openPhcFlow}>Start collection →</button></div>
              </div>
            </div>}
            {canLab && <div className={`flow-card${tab==='specimens' && ['labtech','pathologist'].includes(state.role) ? ' active' : ''}`}>
              <span className="flow-num">2</span>
              <div className="flow-copy">
                <strong>Lab Receive, QC &amp; Authorise</strong>
                <span className="small muted">Offline handoff verify · 2–8°C arrival check · Accept vs Reject hard-lock · Pathologist 2FA · Recollection</span>
                <div className="flow-actions">
                  <button className="btn btn-teal btn-sm" data-testid="flow-lab" onClick={openLabFlow}>Open lab workflow →</button>
                  <button className="btn btn-outline btn-sm" data-testid="flow-pathologist" onClick={openPathologistFlow}>Pathologist 2FA →</button>
                </div>
              </div>
            </div>}
            <div className={`flow-card${tab==='verify' ? ' active' : ''}`}>
              <span className="flow-num">3</span>
              <div className="flow-copy">
                <strong>Track My Sample (Patient)</strong>
                <span className="small muted">Public <span className="hash-mono">BC-xxxx</span> + <span className="hash-mono">PAT-xxxx</span> lookup — valid report or active recollection status, no login needed.</span>
                <div className="flow-actions"><button className="btn btn-teal btn-sm" data-testid="flow-patient" onClick={openPatientFlow}>Track sample →</button></div>
              </div>
            </div>
          </div>}

          <div className="stats app-stats">{stats.map(([l,n]) => <div className="stat" key={l}><div className="n">{n}</div><div className="l">{l}</div></div>)}</div>

        {tab === 'collect' && (
          <div className="grid2">
            <div>
            <form className="panel" onSubmit={e => {
              e.preventDefault();
              if (!cForm.patCode) { S.setMsg({ kind:'err', text:'Select an existing patient or register a new patient before registering the specimen.' }); return; }
              if (requiresSpecificConsent && !cForm.hivConsent) { S.setMsg({ kind:'err', text:'Record the HIV/AIDS Act 2017 specific informed consent before collecting this sensitive test.' }); return; }
              act(() => {
                const out = S.collect({ ...cForm, patientAgeYears: selectedPatient?.age, recollectionOf: cForm.recollectionOf || undefined });
                setCollectedResult(out.specimen);
                setSelectedId(out.specimen.id);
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
                          placeholder="Search by name, PT token, PAT code, village, language, or last 4 phone digits…" />
                        <span className="combobox-caret" aria-hidden="true">▾</span>
                      </div>
                      <button type="button" className="btn btn-outline btn-sm" data-testid="new-patient-btn" onClick={() => { setPatientTab('new'); setComboOpen(false); }}>+ New Patient</button>
                    </div>
                    {comboOpen && (
                      <ul className="patient-options" data-testid="patient-options" id="patient-listbox" role="listbox" aria-label="Matching patients">
                        {patientMatches.length ? patientMatches.map((p, idx) => {
                          const full = canSeeFullName ? (p.name || '') : '';
                          const shown = full || p.maskedName || 'Pseudonymised ledger record';
                          const rich = patientRichMeta(p);
                          return (
                            <li key={p.code} id={`patient-option-${idx}`} role="option"
                              aria-selected={comboIndex === idx} className={`patient-option${cForm.patCode===p.code ? ' selected' : ''}${comboIndex===idx ? ' active' : ''}`}
                              onMouseDown={e => { e.preventDefault(); choosePatient(p); }}
                              onMouseEnter={() => setComboIndex(idx)}>
                              <span className="patient-option-main">
                                <span className="patient-option-name">{shown}</span>
                                <span className="patient-option-meta">{patientMeta(p)}</span>
                                {rich.length > 0 && (
                                  <span className="patient-option-detail small muted" style={{display:'block'}}>{rich.join(' · ')}</span>
                                )}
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
                              <span>{patientMeta(selectedPatient)}</span>
                            </div>
                            {patientRichMeta(selectedPatient, { includeReference: true }).length > 0 && (
                              <div className="patient-selected-detail small muted" data-testid="patient-selected-details" style={{marginTop:4}}>
                                {patientRichMeta(selectedPatient, { includeReference: true }).join(' · ')}
                              </div>
                            )}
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
                      <label className="field"><span>Preferred Language <span className="small muted">(optional)</span></span>
                        <select data-testid="new-patient-language" value={npForm.preferredLanguage} onChange={e => setNpForm({ ...npForm, preferredLanguage:e.target.value })}>
                          <option value="">Not specified</option>
                          <option>Hindi</option><option>Chhattisgarhi</option><option>Marathi</option><option>English</option><option>Other</option>
                        </select></label>
                      <label className="field"><span>Notice Preference <span className="small muted">(DPDP consent notice)</span></span>
                        <select data-testid="new-patient-notice" value={npForm.noticePreference} onChange={e => setNpForm({ ...npForm, noticePreference:e.target.value })}>
                          <option value="">Not specified</option>
                          <option>Spoken</option>
                          <option>Written Local Script</option>
                          <option>Guardian</option>
                        </select></label>
                    </div>
                    {npIsMinor && (
                      <label className="field"><span>Guardian / Parent Name <em className="req">*</em></span>
                        <input data-testid="new-patient-guardian" value={npForm.guardianName}
                          onChange={e => setNpForm({ ...npForm, guardianName:e.target.value })} placeholder="Parent / guardian full name" required /></label>
                    )}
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
                      <span>{npIsMinor ? 'Parent / Guardian consent recorded (minor patient under India DPDP Act).' : 'Patient consent recorded for diagnostic use and DPDP-compliant encrypted storage.'}</span></label>
                    <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                      <button className="btn btn-teal" type="button" data-testid="create-patient-btn" onClick={submitNewPatient}>Create patient &amp; select</button>
                      <button className="btn btn-outline" type="button" onClick={() => { setPatientTab('existing'); setNpForm(emptyPatientForm()); }}>Cancel</button>
                    </div>
                  </div>
                )}
              </div>
              <label className="field"><span>Test Type</span>
                <select data-testid="test-type-select" value={cForm.testType} onChange={e=>setCForm({...cForm,testType:e.target.value,hivConsent:false})}>
                  <optgroup label="Common Rural PHC">
                    {commonTestNames.map(t => <option key={t} value={t}>{D.TEST_TYPE_LABELS?.[t] || t} — {t}</option>)}
                  </optgroup>
                  <optgroup label="All reference tests">
                    {otherReferenceTests.map(t => <option key={t.test_id} value={t.test_name}>{t.test_name} — {t.discipline}</option>)}
                  </optgroup>
                </select></label>
              <label className="field"><span>Collecting facility</span>
                <select value={cForm.phc} onChange={e=>setCForm({...cForm,phc:e.target.value})}>{facilityOptions.map(t=><option key={t}>{t}</option>)}</select>
                {facilityRegistrationNote(cForm.phc) && <span className="facility-status-note" data-testid="facility-status-note">⚠ {facilityRegistrationNote(cForm.phc)}</span>}</label>
              <label className="field"><span>Collected volume (mL) — minimum ≥ {selectedMinVolume ?? '—'} mL{isMinorPatient ? ' (paediatric / neonatal minimum)' : ''}</span>
                <input type="number" step="0.1" min="0" value={cForm.volumeMl} onChange={e=>setCForm({...cForm,volumeMl:e.target.value})} required/>
                {selectedRule?.recommended_volume_ml && <span className="small muted" style={{display:'block',marginTop:4}}>Recommended collection: {selectedRule.recommended_volume_ml} {selectedRule.volume_unit || 'mL'}.</span>}</label>
              <label className="field"><span>Assigned laboratory</span>
                <select value={cForm.assignedLab} onChange={e=>setCForm({...cForm,assignedLab:e.target.value})}>{labOptions.map(t=><option key={t}>{t}</option>)}</select>
                {facilityRegistrationNote(cForm.assignedLab) && <span className="facility-status-note" data-testid="lab-status-note">⚠ {facilityRegistrationNote(cForm.assignedLab)}</span>}</label>
              <label className="field"><span>Packing temperature (°C) — expected {selectedWindow.minC}–{selectedWindow.maxC}°C</span>
                <input type="number" step="0.1" value={cForm.packTemp} onChange={e=>setCForm({...cForm,packTemp:e.target.value})} required/></label>
              <label className="checkrow"><input type="checkbox" checked={cForm.sealIntact} onChange={e=>setCForm({...cForm,sealIntact:e.target.checked})}/>
                <span>Pre-seal check 1/2: tamper-evident seal intact and barcode label affixed to the tube (not the cap).</span></label>
              <label className="checkrow"><input type="checkbox" checked={cForm.coldPackOk} onChange={e=>setCForm({...cForm,coldPackOk:e.target.checked})}/>
                <span>Pre-seal check 2/2: {selectedWindow.doNotRefrigerate
                  ? `insulated ambient transport prepared at ${selectedWindow.minC}–${selectedWindow.maxC}°C — no ice packs or refrigeration.`
                  : selectedWindow.maxC <= 0
                    ? `frozen transport prepared at ${selectedWindow.minC}–${selectedWindow.maxC}°C.`
                    : `conditioned cold packs / cold box ready (${selectedWindow.minC}–${selectedWindow.maxC}°C maintained in transit).`}</span></label>
              {requiresSpecificConsent && (
                <label className="checkrow" data-testid="hiv-consent-row"><input type="checkbox" data-testid="hiv-consent-check" checked={cForm.hivConsent}
                  onChange={e=>setCForm({...cForm,hivConsent:e.target.checked})} required/>
                  <span><strong>HIV/AIDS Act 2017 specific informed consent recorded</strong> (separate from general diagnostic consent).</span></label>
              )}
              <label className="checkrow" data-testid="clsi-id-row"><input type="checkbox" data-testid="clsi-id-check" checked={clsiIdConfirmed}
                onChange={e=>setClsiIdConfirmed(e.target.checked)}/>
                <span>CLSI 2-identifier check: <span className="hash-mono">{cForm.patCode || 'PAT-…'}</span> + {patientSecondId(selectedPatient)} (no name on the tube).</span></label>
              <button className="btn btn-teal" type="submit">Generate barcode &amp; register</button>
              {demoMode && state.role !== 'collector' && <p className="small" style={{marginTop:10}}>Note: you are acting as <strong>{D.ROLES[state.role].label}</strong> — registration will be refused. Switch to the PHC Nurse role from <strong>Demo Mode</strong> below.</p>}
            </form>
            </div>
            {!collectedResult ? (
              <div className="panel prep-panel" data-testid="preparation-guide">
                <h3>Specimen Preparation Guide</h3>
                <p className="small muted">Live instructions for the selected test and patient age.</p>
                {selectedRule ? (
                  <>
                    <div className="prep-section">
                      <h4>Tube &amp; additive</h4>
                      <div className="prep-tube-line">
                        <strong>{selectedRule.container || selectedRule.container_name || '—'}</strong>
                        {selectedRule.cap_colour && <span className="cap-badge">{selectedRule.cap_colour}</span>}
                      </div>
                      {selectedRule.order_of_draw_position && <p className="small">Order of draw: {selectedRule.order_of_draw_position}</p>}
                      {selectedRule.mix_invert && <p className="small">{selectedRule.mix_invert}</p>}
                    </div>
                    <div className="prep-grid">
                      <div className="prep-metric"><span>Required volume</span><strong>{selectedMinVolume ?? '—'} mL</strong><small>{isMinorPatient ? 'Paediatric / neonatal minimum' : 'Adult minimum'}</small></div>
                      <div className="prep-metric"><span>Transport</span><strong className={selectedWindow.doNotRefrigerate ? 'prep-temp-warning' : ''}>{tempGuideLabel}</strong>{selectedRule.recommended_volume_ml && <small>Recommended collect {selectedRule.recommended_volume_ml} {selectedRule.volume_unit || 'mL'}</small>}</div>
                    </div>
                    {(selectedRule.light_protection && !/^no$/i.test(selectedRule.light_protection)) || selectedRule.timing_requirement || selectedRule.documented_substitution ? (
                      <div className="prep-notes">
                        {selectedRule.light_protection && !/^no$/i.test(selectedRule.light_protection) && <p><strong>Light protection:</strong> {selectedRule.light_protection}</p>}
                        {selectedRule.timing_requirement && <p><strong>Timing:</strong> {selectedRule.timing_requirement}</p>}
                        {selectedRule.documented_substitution && <p><strong>Substitution:</strong> {selectedRule.documented_substitution}</p>}
                      </div>
                    ) : null}
                    <div className="prep-checklist" data-testid="prep-readiness">
                      <div className={selectedPatient ? 'done' : ''}><span>{selectedPatient ? '✓' : '○'}</span> Patient selected</div>
                      <div className={prepVolumeOk ? 'done' : ''}><span>{prepVolumeOk ? '✓' : '○'}</span> Volume ≥ {selectedMinVolume ?? '—'} mL</div>
                      <div className={prepTempOk ? 'done' : ''}><span>{prepTempOk ? '✓' : '○'}</span> Temperature within {selectedWindow.minC}–{selectedWindow.maxC}°C</div>
                      <div className={prepSealsOk ? 'done' : ''}><span>{prepSealsOk ? '✓' : '○'}</span> Seal &amp; transport checks</div>
                    </div>
                  </>
                ) : <p className="muted">Select a test to see its preparation rules.</p>}
              </div>
            ) : (
              <div className="panel collected-panel" data-testid="collected-tube-card">
                <h3>Registered — Tube Label &amp; Dispatch</h3>
                <p className="small muted">Print the permanent tube label now. Generate the courier handoff only when the sample is ready to leave.</p>
                <div className="label-card collected-label">
                  <RealBarcode text={collectedSpecimen.id} height={48}/>
                  <div className="hash-mono" style={{fontWeight:800,marginTop:6}}>{collectedSpecimen.id} · {collectedSpecimen.patCode}</div>
                  <div className="small muted" style={{marginTop:4}}>{collectedSpecimen.testType} · {collectedSpecimen.phc} · {collectedSpecimen.volumeMl} mL</div>
                </div>
                <div className="collected-actions">
                  <button className="btn btn-outline btn-sm" type="button" data-testid="print-collected-label" onClick={() => setPrintSpec(collectedSpecimen)}>🖨 Print Tube Label</button>
                  <button className="btn btn-outline btn-sm" type="button" data-testid="open-handout-slip" onClick={() => {
                    const pat = (S.patients || []).find(p => p.code === collectedSpecimen.patCode);
                    setHandout({ pid: collectedSpecimen.patCode, barcode: collectedSpecimen.id, name: pat?.name || '', testType: collectedSpecimen.testType, phc: collectedSpecimen.phc });
                  }}>Patient Handout Slip</button>
                </div>
                <button className="btn btn-teal" type="button" data-testid="generate-dispatch-otp" style={{marginTop:12}}
                  onClick={() => act(() => S.issueOtp(collectedSpecimen.id))}>
                  {S.otpSession?.specimenId === collectedSpecimen.id ? 'Refresh Courier QR & OTP' : 'Ready for Dispatch — Generate Courier QR & OTP'}
                </button>
                {S.otpSession?.specimenId === collectedSpecimen.id && (
                  <div className="dispatch-handoff" data-testid="dispatch-handoff-card">
                    <RealQR payload={dispatchQrFor(collectedSpecimen, { ledger: state.ledger, signKey: S.auth?.routeKeyHex || null, dispatcher: authUser?.name || D.ROLES[state.role].actor })} size={260} label={`Dispatch packet QR for ${collectedSpecimen.id}`}/>
                    <div>
                      <span className="small muted">Offline handoff OTP</span>
                      <div className="big-otp">{S.otpSession.otp}</div>
                      <span className="small muted">Show this v:2 dispatch packet QR + 6-digit code to the courier. The packet QR carries no patient or test detail.</span>
                    </div>
                  </div>
                )}
                <button className="btn btn-outline btn-sm" type="button" style={{marginTop:12}} onClick={() => setCollectedResult(null)}>Register another sample</button>
              </div>
            )}
          </div>
        )}

        {tab === 'specimens' && (
          <>
          {isLabRole && (
            <div className="panel lab-workbench-head" data-testid="lab-workbench" style={{marginBottom:14}}>
              <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
                <h3 style={{margin:0}}>Lab Workbench</h3>
                <span className="lab-live-pill" data-testid="lab-live-indicator">
                  <span className="online-dot" /> Live sync active
                  {lastSync && <span className="muted small">· {fmt(lastSync)}</span>}
                </span>
                <button type="button" className="btn btn-outline btn-sm" style={{marginLeft:'auto'}} data-testid="lab-refresh"
                  onClick={async () => { const r = await S.refreshSpecimens(); if (r?.ok) setLastSync(new Date().toISOString()); }}>Refresh</button>
              </div>
              {state.role === 'labtech' && (
                <form className="lab-quick-receive" data-testid="lab-quick-receive" onSubmit={quickReceiveSubmit}>
                  <label className="field"><span>Quick receive — Barcode</span>
                    <input data-testid="lab-quick-code" value={quickReceive.code} onChange={e => setQuickReceive(q => ({ ...q, code: e.target.value.toUpperCase() }))} placeholder="BC-00410" /></label>
                  <label className="field"><span>Courier OTP</span>
                    <input data-testid="lab-quick-otp" inputMode="numeric" value={quickReceive.otp} onChange={e => setQuickReceive(q => ({ ...q, otp: e.target.value.replace(/\D/g, '').slice(0, 6) }))} placeholder="6-digit OTP" /></label>
                  <button type="submit" className="btn btn-teal btn-sm" data-testid="lab-quick-receive-btn">Receive at Lab</button>
                  <button type="button" className="btn btn-outline btn-sm" data-testid="lab-quick-scan" onClick={() => setQuickScanOpen(true)}>Verify Packet (USB / Paste)</button>
                </form>
              )}
              <div className="lab-queue-pills" data-testid="lab-queue-pills">
                {LAB_QUEUES.map(q => (
                  <button key={q.key} type="button" className={`lab-queue-pill${labQueue === q.key ? ' active' : ''}`}
                    data-testid={`lab-queue-${q.key}`} onClick={() => {
                      setLabQueue(q.key);
                      const first = state.specimens.find(s => q.statuses.includes(s.status));
                      if (first) setSelectedId(first.id);
                    }}>
                    {q.label}<strong>{labQueueCounts[q.key]}</strong>
                  </button>
                ))}
              </div>
              <ScannerModal open={quickScanOpen} onClose={() => setQuickScanOpen(false)} expectedStage={null}
                signKey={S.auth?.routeKeyHex || null} myFacility={S.auth?.user?.facility_id}
                myRole={S.auth?.user?.role || S.state.role}
                onVerified={(text, a) => {
                  const id = a.payload?.v === 2 ? a.payload.ids?.[0] : a.payload?.id;
                  if (id) { setQuickReceive(q => ({ ...q, code: String(id).toUpperCase() })); setSelectedId(id); }
                }} />
            </div>
          )}
          {state.role === 'courier' && (
            <div className="panel courier-scan-panel" data-testid="courier-scan-workspace" style={{marginBottom:14}}>
              <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
                <h3 style={{margin:0}}>Courier Scan &amp; Active Transit</h3>
                <span className="small muted">Scan the dispatch packet first, then check each physical tube.</span>
              </div>
              <button className="btn btn-teal courier-scan-primary" type="button" data-testid="courier-scan-primary"
                style={{marginTop:10}} onClick={() => setCourierScanOpen(true)}>📷 Scan Dispatch QR / Tube</button>
              <ScannerModal open={courierScanOpen} onClose={() => setCourierScanOpen(false)} expectedStage={null}
                signKey={S.auth?.routeKeyHex || null}
                myFacility={S.auth?.user?.facility_id} myRole={S.auth?.user?.role || S.state.role}
                onVerified={(text, a) => {
                  setCourierScanResult(a);
                  const id = a.payload?.v === 2 ? a.payload.ids?.[0] : a.payload?.id;
                  if (id) setSelectedId(id);
                }} />
              {courierScanResult && (
                <div className="msg ok" data-testid="courier-scan-result" style={{marginTop:10}}>
                  {courierScanResult.payload?.v === 2
                    ? `✓ Packet ${courierScanResult.pkg || courierScanResult.payload.pkg}: ${courierScanResult.checkedTubes?.length || 0}/${courierScanResult.payload.ids.length} tube(s) matched · ${courierScanResult.payload.from} → ${courierScanResult.payload.to} · transit ${Number(courierScanResult.elapsedHours || 0).toFixed(1)}h`
                    : `✓ Handoff QR verified for ${courierScanResult.payload?.id || 'specimen'} — enter the spoken TOTP to accept custody.`}
                </div>
              )}
              {courierScanResult?.payload?.v === 2 && (() => {
                const packet = courierScanResult;
                const ids = packet.payload.ids || [];
                const checked = (packet.checkedTubes || []).map(x => String(x).toUpperCase());
                const allMatched = ids.length > 0 && ids.every(id => checked.includes(String(id).toUpperCase())) && (packet.missingTubes || []).length === 0;
                const pickupIds = ids.filter(id => {
                  const s = state.specimens.find(x => x.id === id);
                  return !s || s.status === 'COLLECTED';
                });
                const receiveIds = ids.filter(id => state.specimens.find(x => x.id === id)?.status === 'WITH_COURIER');
                const run = (list, mode) => { if (!allMatched) return; try { S.confirmPacketReceiptMany(list, packet, mode); } catch { /* message shown */ } };
                return (
                  <div data-testid="dashboard-courier-scan-actions" style={{marginTop:10}}>
                    {!allMatched && <div className="msg err" style={{marginBottom:8}}>Match all tube barcode(s) ({ids.join(', ')}) before confirming custody.</div>}
                    <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
                      {pickupIds.length > 0 && <button type="button" className="btn btn-teal" data-testid="dashboard-courier-pickup" disabled={!allMatched} onClick={() => run(pickupIds, 'WITH_COURIER')}>✓ Barcode Matched — Confirm Pickup (In Transit)</button>}
                      {receiveIds.length > 0 && <button type="button" className="btn btn-teal" data-testid="dashboard-courier-receive" disabled={!allMatched} onClick={() => run(receiveIds, 'RECEIVED')}>✓ Barcode Matched — Mark Received at Lab</button>}
                    </div>
                  </div>
                );
              })()}
              <h4 style={{margin:'16px 0 6px'}}>Active packets ({courierActive.length})</h4>
              {courierActive.length ? (
                <div style={{display:'grid',gap:6}}>
                  {courierActive.map(s => (
                    <button key={s.id} type="button" className={`spec-item${courierFocus?.id === s.id ? ' selected' : ''}`}
                      data-testid={`courier-active-${s.id}`} onClick={() => setSelectedId(s.id)}>
                      <span className="row1"><strong className="hash-mono">{s.id}</strong><span className={`status ${s.status}`}>{s.status.replace(/_/g,' ')}</span></span>
                      <span className="small muted" style={{display:'block',marginTop:6}}>{D.visibleTestLabel(s, state.role)} · {s.phc} → {s.assignedLab}</span>
                    </button>
                  ))}
                </div>
              ) : <p className="small muted">No active packets held or awaiting pickup.</p>}
              {courierFocus && (
                <div className="courier-quick-actions" style={{marginTop:12}}>
                  <span className="small"><strong>Quick actions for {courierFocus.id}</strong></span>
                  <div className="inline-form" style={{marginTop:6}}>
                    <label className="field"><span>Transit temperature °C</span>
                      <input type="number" step="0.1" data-testid="courier-temp-input" value={courierTemp} onChange={e => setCourierTemp(e.target.value)} /></label>
                    <button className="btn btn-outline btn-sm" type="button" data-testid="courier-record-temp"
                      disabled={courierFocus.status !== 'WITH_COURIER'} onClick={() => act(() => S.recordTemp(courierFocus.id, courierTemp))}>Record Temp</button>
                    <label className="field"><span>Delay reason</span>
                      <select data-testid="courier-delay-select" value={courierDelay} onChange={e => setCourierDelay(e.target.value)}>
                        {D.DELAY_REASONS.map(r => <option key={r}>{r}</option>)}
                      </select></label>
                    <button className="btn btn-outline btn-sm" type="button" data-testid="courier-report-delay"
                      disabled={courierFocus.status !== 'WITH_COURIER'} onClick={() => act(() => S.reportDelay(courierFocus.id, { reason: courierDelay }))}>Report Delay</button>
                  </div>
                </div>
              )}
            </div>
          )}
          {state.role === 'collector' && (
            <div className="panel" data-testid="batch-bag-panel" style={{marginBottom:14}}>
              <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
                <h3 style={{margin:0}}>Batch Bag Dispatch</h3>
                <span className="small muted">Select COLLECTED tubes for one lab, then share one v:2 packet QR with the courier.</span>
              </div>
              {bagCandidates.length ? (
                <div className="batch-bag-list" style={{display:'grid',gap:6,marginTop:10,maxHeight:190,overflow:'auto'}}>
                  {bagCandidates.map(s => (
                    <label key={s.id} className="checkrow" style={{margin:0}}>
                      <input type="checkbox" data-testid={`bag-check-${s.id}`} checked={bagIds.includes(s.id)} onChange={() => toggleBagTube(s.id)} />
                      <span><span className="hash-mono">{s.id}</span> · {D.visibleTestLabel(s, state.role)} · → {s.assignedLab}</span>
                    </label>
                  ))}
                </div>
              ) : <p className="small muted" style={{marginTop:8}}>No COLLECTED tubes awaiting dispatch.</p>}
              <button className="btn btn-teal btn-sm" type="button" data-testid="bundle-bag-btn" style={{marginTop:10}}
                disabled={!bagIds.length} onClick={bundleBagDispatch}>Bundle Bag Dispatch QR</button>
              {bagPacket && (
                <div data-testid="batch-bag-qr" style={{marginTop:12,display:'flex',gap:14,flexWrap:'wrap',alignItems:'flex-start'}}>
                  <RealQR payload={bagPacket.payload} size={260} label={`Batch bag dispatch QR ${bagPacket.pkgId}`}/>
                  <div className="small" style={{lineHeight:1.6}}>
                    <div><strong>{bagPacket.pkgId}</strong> · {bagPacket.ids.length} tube(s)</div>
                    <div><strong>Dispatcher:</strong> {authUser?.name || D.ROLES[state.role].actor}</div>
                    <div><strong>Dispatched:</strong> {fmt(new Date().toISOString())}</div>
                    <div><strong>Destination:</strong> {bagPacket.lab}</div>
                    <div><strong>Tubes:</strong> {bagPacket.ids.map(id => <span key={id} className="hash-mono" style={{marginRight:8}}>{id}</span>)}</div>
                  </div>
                </div>
              )}
            </div>
          )}
          <div className="spec-grid">
            <div>
              {!isLabRole && (
                <div className="inline-form" style={{marginBottom:12}}>
                  <label className="field"><span>Filter by status</span>
                    <select value={filter} onChange={e=>setFilter(e.target.value)}>
                      <option>ALL</option>{D.STATUSES.map(s=><option key={s}>{s}</option>)}
                    </select></label>
                </div>
              )}
              {isLabRole && <div className="small muted" style={{marginBottom:10}}>{labQueueDef.label} · {listSpecimens.length} specimen(s)</div>}
              {listSpecimens.map(s => (
                <button key={s.id} className={`spec-item${detailSpec && detailSpec.id===s.id?' selected':''}`} onClick={() => { setSelectedId(s.id); setOtpInput(''); }}>
                  <span className="row1"><strong className="hash-mono">{s.id}</strong><span className={`status ${s.status}`}>{s.status.replace(/_/g,' ')}</span></span>
                  <span className="small muted" style={{display:'block',marginTop:7}}>{D.visibleTestLabel(s, state.role)} · {s.phc}<br/>{s.patCode} · collected {fmt(s.collectedAt)}{s.excursion ? ' · ⚠ cold-chain excursion' : ''}</span>
                </button>
              ))}
              {!listSpecimens.length && <p className="muted">{isLabRole ? 'No specimens in this queue.' : 'No specimens. Register one in “Collect specimen”.'}</p>}
            </div>
            {detailSpec && <SpecimenDetail spec={detailSpec} S={S} act={act} demoMode={demoMode} onPrint={() => setPrintSpec({ ...detailSpec, testType: D.visibleTestLabel(detailSpec, state.role) })} onSelectSpecimen={(id) => setSelectedId(id)}
              otpInput={otpInput} setOtpInput={setOtpInput} tempInput={tempInput} setTempInput={setTempInput}
              resultInput={resultInput} setResultInput={setResultInput} allEvents={state.ledger} />}
          </div>
          </>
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
                  <td style={{minWidth:200}}>{redactPayloadForRole(ev.payload, state.role)}</td>
                  <td className="hash-mono">{shortHash(ev.hash,10)}<br/><span className="muted">← {shortHash(ev.prevHash,10)}</span></td>
                  <td><span className={`sync-badge ${ev.sync}`}>{ev.sync}</span></td>
                </tr>))}
              </tbody></table></div>
            <p className="small muted">Reconciliation rule: canonical order is hash-chain order (seq), never device timestamps or arrival time. Duplicate packets (same hash) are dropped by <em>Reconcile</em>. {D.clockSkewReport(state.ledger).length > 0 && <span>Clock-skew detected at seq {D.clockSkewReport(state.ledger).map(x=>x.seq).join(', ')} (device time went backwards vs chain order — flagged, not fatal).</span>}</p>
            <p className="small muted">Tamper check: this edits the most recent RESULT_LOCKED payload without re-hashing. “Verify chain” then fails at exactly that sequence.{demoMode ? ' Reset demo data restores the seed chain.' : ''}</p>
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
        <ProfileModal S={S} open={showProfile} onClose={() => setShowProfile(false)} />
        <DemoDrawer enabled={demoMode} />
        </main>
      </div>
    </div>
  );
}

function Oversight({ S, act, selectSpecimen, showOps = false }) {
  const { state } = S;
  const m = D.metrics(state);
  const exceptions = D.exceptionList(state);
  const isDistrictAdmin = S.auth?.user?.role === 'DISTRICT_ADMIN' || S.state.role === 'auditor';
  const canProvision = isDistrictAdmin || S.auth?.user?.role === 'SUPERVISOR_MO' || S.state.role === 'supervisor';
  const [srvAlerts, setSrvAlerts] = useState(null);
  const [srvNotifs, setSrvNotifs] = useState(null);
  const [srvMsg, setSrvMsg] = useState('');
  const loadSrv = async () => {
    const h = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
    try {
      const [a, n] = await Promise.all([fetch(apiUrl('/api/alerts'), { headers: h }), fetch(apiUrl('/api/notifications'), { headers: h })]);
      if (!a.ok || !n.ok) throw new Error(`api ${a.status}/${n.status}`);
      setSrvAlerts((await a.json()).alerts);
      setSrvNotifs((await n.json()).notifications);
      setSrvMsg('');
    } catch {
      setSrvAlerts(null); setSrvNotifs(null);
      setSrvMsg(S.auth?.token ? 'API server unreachable — showing the local exception queue only.' : 'Sign in as Supervising Clinician / District Admin with the API online to load server alerts; showing the local queue only.');
    }
  };
  useEffect(() => { if (showOps) loadSrv(); }, [S.auth?.token, showOps]);
  const runSweep = async () => {
    const h = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
    try {
      const r = await fetch(apiUrl('/api/worker/sweep'), { method: 'POST', headers: h });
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
          {!exceptions.length && <p className="muted">No exceptions. The seed data includes BC-00409 (dispatched, not acknowledged) and BC-00411 (cold-chain excursion) for a realistic starting queue.</p>}
          {exceptions.map(s => (
            <button key={s.id} className="spec-item" onClick={() => selectSpecimen(s.id)}>
              <span className="row1"><strong className="hash-mono">{s.id}</strong><span className={`status ${s.status}`}>{s.status.replace(/_/g,' ')}</span></span>
              <span className="small muted" style={{display:'block',marginTop:6}}>
                {D.visibleTestLabel(s, S.state.role)} · {[s.excursion && '⚠ cold-chain excursion', s.qc?.result==='REJECT' && `QC rejected: ${s.qc.reason}`, s.delays?.length && `${s.delays.length} delay report(s)`, D.isStuck(s) && `STUCK: ${D.isStuck(s)}`].filter(Boolean).join(' · ')}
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
      {isDistrictAdmin && <FacilityApprovalQueue S={S} />}
      {canProvision && <StaffProvisioning S={S} />}
      {isDistrictAdmin && <DeviceRevocation S={S} act={act} />}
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

function ProfileModal({ S, open, onClose }) {
  const [copied, setCopied] = useState(false);
  if (!open) return null;
  const user = S.auth?.user || {};
  const role = user.role || SERVER_ROLE[S.state.role] || 'PHC_STAFF';
  const demoKey = Object.keys(SERVER_ROLE).find(k => SERVER_ROLE[k] === role);
  const demoAcct = demoKey ? DEMO_LOGIN[demoKey] : null;
  const fallback = demoAcct && (S.auth?.offline || (user.email && user.email === demoAcct.email)) ? demoAcct : null;
  const staffName = user.name || D.ROLES[S.state.role]?.actor || user.email || 'Staff';
  const facilityCode = user.facility_code || fallback?.facility_code || 'Not assigned';
  const phone = user.phone || fallback?.phone || '—';
  const facility = user.facility_id || fallback?.facility_id || D.ROLES[S.state.role]?.home || '—';
  const district = user.district_id || '—';
  const deviceId = S.auth?.deviceId || 'local';
  const sessionMode = S.auth?.offline || !S.auth?.token ? 'Offline cached session' : 'Server-verified';
  const actorToken = user.actor_token || '';
  const hprId = user.hpr_id || '';
  const languagesKnown = user.languages_known || '';
  const deviceChannel = user.device_channel || '';
  const allowedSignatureType = user.allowed_signature_type || '';
  const isPathologist = String(user.role || '').toUpperCase() === 'PATHOLOGIST';
  const isLabTeam = ['LAB_TECH', 'PATHOLOGIST'].includes(String(user.role || '').toUpperCase());
  const copyCode = async () => {
    if (!facilityCode || facilityCode === 'Not assigned') return;
    try { await navigator.clipboard.writeText(facilityCode); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setCopied(false); }
  };
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Staff and facility profile"
      data-testid="profile-modal" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card profile-card">
        <div className="profile-head">
          <div>
            <span className="pill">Staff &amp; Facility Profile</span>
            <h3>{staffName}</h3>
            <p className="small muted">{user.email || '—'} · {phone}</p>
          </div>
          <button className="btn btn-outline btn-sm" type="button" onClick={onClose} data-testid="profile-close">Close</button>
        </div>
        <div className="profile-grid">
          <div className="profile-item"><span>Role &amp; Tier</span><strong data-testid="profile-role">{ROLE_LABELS[role] || role}{PROFILE_TIER[role] ? ` · ${PROFILE_TIER[role]}` : ''}</strong></div>
          <div className="profile-item"><span>Facility</span><strong data-testid="profile-facility">{facility}</strong></div>
          <div className="profile-item"><span>District / Block</span><strong>{district}</strong></div>
          <div className="profile-item"><span>Session Mode</span><strong data-testid="profile-session">{sessionMode}</strong></div>
          <div className="profile-item"><span>Bound Device ID</span><strong className="hash-mono" data-testid="profile-device">{deviceId}</strong></div>
          {actorToken && <div className="profile-item"><span>Actor Token</span><strong className="hash-mono" data-testid="profile-actor-token">{actorToken}</strong></div>}
          {hprId && <div className="profile-item"><span>HPR ID</span><strong data-testid="profile-hpr-id">{hprId}</strong></div>}
          {languagesKnown && <div className="profile-item"><span>Languages Known</span><strong data-testid="profile-languages">{languagesKnown}</strong></div>}
          {deviceChannel && <div className="profile-item"><span>Device Channel</span><strong data-testid="profile-device-channel">{deviceChannel}</strong></div>}
          {allowedSignatureType && <div className="profile-item"><span>Allowed Signature Type</span><strong data-testid="profile-signature-type">{allowedSignatureType}</strong></div>}
          {isPathologist && <div className="profile-item"><span>Pathologist 2FA</span><strong data-testid="profile-2fa">{user.totp_enrolled ? 'Enrolled ✓' : 'Not enrolled — activate an invite'}</strong></div>}
          <div className="profile-item profile-code">
            <span>Facility Code</span>
            <strong className="hash-mono" data-testid="profile-facility-code">{facilityCode}</strong>
            <button className="btn btn-outline btn-sm" type="button" data-testid="profile-copy-code" onClick={copyCode} disabled={facilityCode === 'Not assigned'}>
              {copied ? '✓ Copied' : 'Copy'}
            </button>
          </div>
        </div>
        <p className="small muted" style={{marginTop:12}}>Facility codes identify this PHC / lab on labels and reports. Share the code — never a patient's identity.</p>
        {isLabTeam && <p className="small muted" style={{marginTop:8}} data-testid="lab-team-note">Lab team: a District Admin or Supervisor can invite a Pathologist / Lab Technician from <strong>Advanced / Ops → Staff Provisioning</strong>. Pathologist reports require an enrolled 2FA secret.</p>}
      </div>
    </div>
  );
}

function FacilityApprovalQueue({ S }) {
  const [requests, setRequests] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const headers = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
  const load = async () => {
    if (!S.auth?.token) { setRequests(null); setMsg('Sign in as District Admin with the API online to load facility requests.'); return; }
    try {
      const r = await fetch(apiUrl('/api/admin/facility-requests'), { headers });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setRequests(b?.requests || []);
      setMsg('');
    } catch (e) {
      setRequests(null);
      setMsg(`Facility requests unavailable: ${e.message} — offline fallback; approvals need the API.`);
    }
  };
  useEffect(() => { load(); }, [S.auth?.token]);
  const review = async (requestId, action) => {
    setBusy(`${requestId}:${action}`);
    try {
      const r = await fetch(apiUrl(`/api/admin/facility-requests/${encodeURIComponent(requestId)}/${action}`), { method: 'POST', headers });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setMsg(`Request ${requestId} ${action === 'approve' ? 'approved' : 'rejected'}.`);
      await load();
    } catch (e) {
      setMsg(`${action === 'approve' ? 'Approval' : 'Rejection'} failed: ${e.message}`);
    } finally { setBusy(''); }
  };
  const pending = (requests || []).filter(r => r.status === 'PENDING_APPROVAL');
  return (
    <div className="panel" style={{marginTop:20}} data-testid="facility-approvals">
      <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
        <h3 style={{margin:0}}>Pending Facility Registrations</h3>
        <span className="small muted">District Admin · PHC / LAB onboarding queue</span>
        <button className="btn btn-outline btn-sm" style={{marginLeft:'auto'}} onClick={load} data-testid="facility-requests-refresh">Refresh</button>
      </div>
      {msg && <div className={`msg ${/failed|unavailable/i.test(msg) ? 'err' : 'info'}`} data-testid="facility-approvals-msg">{msg}</div>}
      {requests === null ? (
        <p className="small muted">No live queue loaded. Sign in as a District Admin against the API to review PHC/LAB registrations.</p>
      ) : !pending.length ? (
        <p className="small muted" data-testid="facility-requests-empty">No pending facility registrations.</p>
      ) : (
        <div className="facility-request-list">
          {pending.map(r => (
            <div key={r.request_id} className="facility-request" data-testid={`facility-request-${r.request_id}`}>
              <div className="facility-request-main">
                <div className="row1">
                  <strong>{r.facility_name}</strong>
                  <span className="status PENDING">{r.facility_type}</span>
                </div>
                <div className="small muted">{r.request_id} · {r.facility_code} · {r.district_block} · Head {r.head_name} · {r.phone}</div>
                {facilityRegistrationNote(r.facility_name) && <span className="facility-status-note" data-testid={`facility-status-${r.request_id}`}>⚠ {facilityRegistrationNote(r.facility_name)}</span>}
              </div>
              <div className="facility-request-actions">
                <button className="btn btn-teal btn-sm" disabled={busy === `${r.request_id}:approve`}
                  onClick={() => review(r.request_id, 'approve')} data-testid={`approve-${r.request_id}`}>Approve</button>
                <button className="btn btn-outline btn-sm" disabled={busy === `${r.request_id}:reject`}
                  onClick={() => review(r.request_id, 'reject')} data-testid={`reject-${r.request_id}`}>Reject</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function StaffProvisioning({ S }) {
  const defaultFacility = S.auth?.user?.facility_id || D.REFERENCE_FACILITIES[0]?.facility_name || '';
  const facilityOptions = useMemo(() => Array.from(new Set([
    ...D.REFERENCE_FACILITIES.map(f => f.facility_name),
    S.auth?.user?.facility_id,
  ].filter(Boolean))), [S.auth?.user?.facility_id]);
  const [form, setForm] = useState({ name: '', phone: '', role: 'COURIER', facility_id: defaultFacility, sms_only: true });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError(''); setResult(null);
    try {
      const r = await fetch(apiUrl('/api/admin/invites'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {}) },
        body: JSON.stringify({ ...form, sms_only: form.role === 'COURIER' && form.sms_only }),
      });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setResult(b);
    } catch (err) {
      setError(err.message);
    } finally { setBusy(false); }
  };
  const isCourier = form.role === 'COURIER';
  return (
    <div className="panel" style={{ marginTop: 20 }} data-testid="staff-provisioning">
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0 }}>Staff &amp; Courier Provisioning</h3>
        <span className="small muted">District Admin / Supervisor · single-use invites or SMS-only couriers</span>
      </div>
      <p className="small">Phone-first field provisioning. An <strong>SMS-only courier</strong> is registered with a mobile number alone — no password or device invite — and can immediately use <span className="hash-mono">HANDOFF</span> / <span className="hash-mono">DELAY</span> on a 2G feature phone.</p>
      <form onSubmit={submit} className="inline-form" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label className="field"><span>Name</span><input data-testid="provision-name" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="e.g. Suresh Kumar" required /></label>
        <label className="field"><span>Mobile number</span><input data-testid="provision-phone" inputMode="tel" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} placeholder="+91…" required /></label>
        <label className="field"><span>Role</span>
          <select data-testid="provision-role" value={form.role} onChange={e => setForm({ ...form, role: e.target.value, sms_only: e.target.value === 'COURIER' })}>
            <option value="COURIER">Courier</option>
            <option value="PHC_STAFF">PHC Staff</option>
            <option value="LAB_TECH">Lab Technician</option>
          </select></label>
        <label className="field"><span>Facility</span>
          <select data-testid="provision-facility" value={form.facility_id} onChange={e => setForm({ ...form, facility_id: e.target.value })}>
            {facilityOptions.map(f => <option key={f}>{f}</option>)}
          </select></label>
        {isCourier && (
          <label className="checkrow" style={{ paddingBottom: 8 }}><input data-testid="provision-sms-only" type="checkbox" checked={form.sms_only} onChange={e => setForm({ ...form, sms_only: e.target.checked })} />
            <span>SMS-only (feature phone, no password)</span></label>
        )}
        <button className="btn btn-teal" type="submit" data-testid="provision-submit" disabled={busy}>{busy ? 'Provisioning…' : isCourier && form.sms_only ? 'Register SMS courier' : 'Create staff invite'}</button>
      </form>
      {error && <div className="msg err" data-testid="provision-error">{error}</div>}
      {result && (
        <div className="msg ok" data-testid="provision-result">
          {result.sms_only || (isCourier && form.sms_only)
            ? <>✓ SMS-only courier <strong>{result.user?.name || form.name}</strong> registered on <strong>{result.user?.phone || form.phone}</strong>. They can text HANDOFF/DELAY now.</>
            : <>✓ Invite created for <strong>{result.name}</strong> ({result.role}). Code: <strong className="hash-mono" data-testid="provision-code">{result.code}</strong> — single-use, expires in 48h.</>}
        </div>
      )}
    </div>
  );
}

function DeviceRevocation({ S, act }) {
  const [deviceId, setDeviceId] = useState('');
  const [courierName, setCourierName] = useState('');
  const [newCourier, setNewCourier] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const headers = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
  const held = (S.state?.specimens || []).filter(s => s.status === 'WITH_COURIER'
    && (!courierName.trim() || String(s.courier || '').toLowerCase().includes(courierName.trim().toLowerCase())));
  const revoke = async (e) => {
    e.preventDefault();
    setBusy('revoke'); setMsg('');
    try {
      const r = await fetch(apiUrl('/api/devices/revoke'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ device_id: deviceId.trim() }),
      });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setMsg(b.revoked ? `Device ${deviceId.trim()} revoked (${b.revoked} active key). Reassign any in-transit specimens below.` : `No active device key matched ${deviceId.trim()} — check the ID.`);
    } catch (err) { setMsg(`Revocation failed: ${err.message}`); }
    finally { setBusy(''); }
  };
  const reassign = (id) => {
    if (!newCourier.trim()) { setMsg('Enter the replacement courier name first.'); return; }
    try {
      act(() => S.reassign(id, { toCourier: newCourier.trim() }));
      setMsg(`${id} reassigned to ${newCourier.trim()}. The custody chain records the change.`);
    } catch (err) { setMsg(`Reassignment failed: ${err.message}`); }
  };
  return (
    <div className="panel" style={{ marginTop: 20 }} data-testid="device-revocation">
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0 }}>Revoke Lost Device &amp; Reassign</h3>
        <span className="small muted">District Admin · device-key revocation + live specimen reassignment</span>
      </div>
      <p className="small">Revoking a lost/compromised device blocks further syncs from that key. In-transit specimens stay tracked — hand each one to a replacement courier so the custody chain continues.</p>
      <form className="inline-form" onSubmit={revoke} style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label className="field"><span>Device ID</span><input data-testid="revoke-device-id" value={deviceId} onChange={e => setDeviceId(e.target.value)} placeholder="dev-…" required /></label>
        <button className="btn btn-red" type="submit" data-testid="revoke-device-btn" disabled={busy === 'revoke'}>{busy === 'revoke' ? 'Revoking…' : 'Revoke device'}</button>
      </form>
      {msg && <div className={`msg ${/failed|no active/i.test(msg) ? 'err' : 'info'}`} data-testid="revoke-msg">{msg}</div>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12, alignItems: 'flex-end' }}>
        <label className="field" style={{ margin: 0 }}><span>Filter by current courier (optional)</span><input value={courierName} onChange={e => setCourierName(e.target.value)} placeholder="e.g. Ravi" /></label>
        <label className="field" style={{ margin: 0 }}><span>Replacement courier name</span><input data-testid="reassign-courier" value={newCourier} onChange={e => setNewCourier(e.target.value)} placeholder="e.g. Suresh (rider 2)" /></label>
      </div>
      {!held.length ? <p className="small muted" style={{ marginTop: 10 }}>No in-transit specimens match this filter.</p> : (
        <div className="facility-request-list" style={{ marginTop: 10 }}>
          {held.map(s => (
            <div key={s.id} className="facility-request">
              <div className="facility-request-main">
                <div className="row1"><strong className="hash-mono">{s.id}</strong><span className="status WITH_COURIER">WITH COURIER</span></div>
                <div className="small muted">{D.visibleTestLabel(s, S.state.role)} · currently {s.courier || 'unassigned'} · → {s.assignedLab}</div>
              </div>
              <div className="facility-request-actions">
                <button className="btn btn-outline btn-sm" data-testid={`reassign-${s.id}`} onClick={() => reassign(s.id)}>Reassign</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SpecimenDetail({ spec, S, act, demoMode = false, otpInput, setOtpInput, tempInput, setTempInput, resultInput, setResultInput, allEvents, onPrint, onSelectSpecimen }) {
  const role = S.state.role;
  const [qcReason, setQcReason] = useState(D.REJECTION_REASONS[0]?.code || D.QC_REJECT_REASONS[0]);
  const [bmwBagRef, setBmwBagRef] = useState('');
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
  const cachedPatient = (S.patients || []).find(p => p.code === spec.patCode);
  const secondIdentifier = patientSecondId(cachedPatient);
  const safeTestLabel = D.visibleTestLabel(spec, S.state.role);
  const rule = D.lookupTestRule(spec.testType);
  const showResultValue = D.canViewResultValue(S.state.role);
  const resultHiddenText = 'Result released — viewable by Supervising Clinician / Patient verification.';
  const packetMeta = scanOk?.payload?.v === 2 ? {
    pkg: scanOk.pkg || scanOk.payload.pkg,
    dispatchTs: scanOk.dispatchTs || scanOk.payload.dt,
    receivedAt: scanOk.receivedAt,
    elapsedHours: scanOk.elapsedHours,
    checkedTubes: scanOk.checkedTubes || [],
    missingTubes: scanOk.missingTubes || [],
  } : null;
  const arrivalTemp = Number(tempInput);
  const arrivalEntered = String(tempInput).trim() !== '' && Number.isFinite(arrivalTemp);
  const window = D.tempWindowFor(spec.testType);
  const frozenWindow = window.maxC < 0;
  const tempWithinWindow = t => Number.isFinite(t) && t >= window.minC && t <= window.maxC && !(!frozenWindow && window.doNotRefrigerate && t <= 8);
  const arrivalPass = arrivalEntered && tempWithinWindow(arrivalTemp);
  const windowLabel = frozenWindow
    ? `${window.minC}–${window.maxC}°C frozen`
    : window.doNotRefrigerate
      ? `${window.minC}–${window.maxC}°C ambient — do not refrigerate`
      : `${window.minC}–${window.maxC}°C`;
  const latestTempReading = spec.tempReadings?.length ? spec.tempReadings[spec.tempReadings.length - 1].temp : null;
  const observedTemp = arrivalEntered ? arrivalTemp : latestTempReading;
  const elapsedHours = spec.collectedAt ? Math.max(0, (Date.now() - new Date(spec.collectedAt).getTime()) / 3.6e6) : 0;
  const handling = Number.isFinite(observedTemp)
    ? D.assessSpecimenHandling(spec, observedTemp, elapsedHours)
    : { ok: true, flags: [] };
  const scaleMin = Math.min(0, window.minC - 2);
  const scaleMax = Math.max(14, window.maxC + 2);
  const tempPct = t => Math.min(100, Math.max(0, ((t - scaleMin) / (scaleMax - scaleMin)) * 100));
  const safeLeft = tempPct(window.minC), safeWidth = Math.max(0, tempPct(window.maxC) - safeLeft);
  const selectedRejection = D.lookupRejectionReason(qcReason) || D.REJECTION_REASONS[0];
  const issues = [];
  if (spec.excursion) issues.push('Cold-chain excursion on record — authorisation is permanently blocked; the Supervising Clinician can order recollection.');
  if (!spec.preSealConfirmed) issues.push('Recollected specimen: PHC pre-seal volume/cold-pack check not yet confirmed — handoff is blocked until it is.');
  const otpSession = S.otpSession && S.otpSession.specimenId === spec.id ? S.otpSession : null;
  return (
    <div className="panel">
      <div style={{display:'flex',gap:14,flexWrap:'wrap',alignItems:'flex-start'}}>
        <div>
          <h3 style={{marginBottom:2}} className="hash-mono">{spec.id}</h3>
          <div className="small muted">{safeTestLabel} · {spec.phc} · patient {spec.patCode} · <span data-testid="clsi-second-id">2nd ID: {secondIdentifier}</span><br/>Collected {fmt(spec.collectedAt)} by {spec.collector}{spec.volumeMl ? ` · ${spec.volumeMl}mL` : ' · volume check pending'} · → {spec.assignedLab}{spec.recollectionOf ? ` · RECOLLECTION of ${spec.recollectionOf}` : ''}{D.isStuck(spec) ? ` · ⚠ STUCK: ${D.isStuck(spec)}` : ''}</div>
        </div>
        <span style={{marginLeft:'auto',display:'flex',gap:8,alignItems:'center'}}><button className="btn btn-outline btn-sm" data-testid="print-label-btn" onClick={() => onPrint && onPrint()}>🖨 Print Label</button><span className={`status ${spec.status}`} style={{fontSize:13,padding:'7px 14px'}}>{spec.status.replace(/_/g,' ')}</span></span>
      </div>

      <details className="custody-pass-drawer" open={demoMode}>
        <summary className="small muted">Show Tube Barcode &amp; Custody QR</summary>
      <div className="custody-pass">
        <div className="custody-pass-head">
          <span>Specimen Identity &amp; Custody Pass</span>
          <span className="small muted">Next handoff: stage {nextHandoffStage(spec)} · scan to verify</span>
        </div>
        <div className="custody-pass-grid">
          <div className="custody-qr">
            <RealQR payload={qrFor(spec, allEvents, S.auth?.routeKeyHex || null)} size={220} label={`Handoff QR for ${spec.id}`}/>
            <span className="small muted">Signed handoff QR</span>
          </div>
          <div className="custody-barcode">
            <RealBarcode text={spec.id} height={52}/>
            <div className="hash-mono" style={{fontWeight:800,marginTop:6}}>{spec.id} · {spec.patCode} · {safeTestLabel}</div>
            <button className="btn btn-outline btn-sm" data-testid="copy-payload-btn" style={{marginTop:10}}
              onClick={async () => { try { await navigator.clipboard.writeText(qrFor(spec, allEvents, S.auth?.routeKeyHex || null)); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied('failed'); setTimeout(() => setCopied(false), 2000); } }}>
              {copied === true ? '✓ Payload copied' : copied === 'failed' ? 'Copy failed — use Inspect below' : '⧉ Copy Payload'}
            </button>
          </div>
        </div>
        <details className="payload-details">
          <summary>Inspect Signed Payload</summary>
          <div className="hash-mono payload-json">{qrFor(spec, allEvents, S.auth?.routeKeyHex || null)}</div>
          <div className="small muted" style={{marginTop:6}}>Signed JSON the QR encodes: specimen · stage · TOTP counter · chain-head prefix · patient code · HMAC signature — verified locally on scan.</div>
        </details>
      </div>
      </details>

      {((spec.status === 'COLLECTED' && role === 'collector') || (spec.status === 'WITH_COURIER' && role === 'courier'))
        && !(otpSession && spec.pendingOtpHash) && (
        <div className="action-box sender-dispatch-qr" data-testid="sender-dispatch-qr" style={{ marginTop: 12 }}>
          <h4>Dispatch Packet QR — receiver scans this</h4>
          <p className="small">Courier scans this QR, then matches each printed <span className="hash-mono">BC-…</span> tube barcode to confirm custody.</p>
          <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <RealQR payload={dispatchQrFor(spec, { ledger: allEvents, signKey: S.auth?.routeKeyHex || null, dispatcher: S.auth?.user?.name || D.ROLES[S.state.role].actor })} size={280} label={`Dispatch packet QR for ${spec.id}`} />
            <div className="small" style={{ minWidth: 180, flex: 1 }}>
              <div><strong>Packet:</strong> <span className="hash-mono">{spec.id}</span></div>
              <div><strong>From:</strong> {spec.phc}</div>
              <div><strong>To:</strong> {spec.assignedLab}</div>
              <div><strong>Handling:</strong> {tempBandFor(spec)}</div>
              <button type="button" className="btn btn-outline btn-sm" style={{ marginTop: 8 }}
                onClick={async () => { try { await navigator.clipboard.writeText(dispatchQrFor(spec, { ledger: allEvents, signKey: S.auth?.routeKeyHex || null, dispatcher: S.auth?.user?.name || D.ROLES[S.state.role].actor })); } catch {} }}>
                ⧉ Copy packet payload
              </button>
            </div>
          </div>
        </div>
      )}

      {issues.map((t,i) => <div key={i} className="msg err" style={{marginTop:12}}>{t}</div>)}

      <h4 style={{margin:'18px 0 4px'}}><IconThermo size={18}/> Temperature readings on record ({windowLabel} required)</h4>
      <div className="range-wrap">
        <div className={`range-track dynamic${spec.excursion ? ' excursion' : ''}`} role="img"
          aria-label={`Cold-chain readings ${spec.tempReadings.map(r => r.temp + '°C').join(', ')}; safe band ${window.minC} to ${window.maxC} degrees`}>
          <span className="range-safe-band" style={{ left: `${safeLeft}%`, width: `${safeWidth}%` }} />
          {spec.tempReadings.map((r,i) => {
            const pct = tempPct(r.temp);
            const bad = !tempWithinWindow(r.temp);
            const isNow = i === spec.tempReadings.length - 1;
            return <span key={i} className={`range-marker${bad ? ' bad' : ''}${isNow ? ' now' : ''}`}
              style={{ left: `${pct}%` }} title={`${r.temp}°C — ${r.note}${bad ? ' (EXCURSION)' : ''}${isNow ? ' · latest' : ''}`} />;
          })}
        </div>
        <div className="range-labels"><span>{scaleMin}°C</span><span className="safe">{window.minC}°C safe</span><span className="safe">{window.maxC}°C safe</span><span>{scaleMax}°C</span></div>
      </div>
      <div className="small muted">{spec.tempReadings.length ? `Latest: ${spec.tempReadings[spec.tempReadings.length-1].temp}°C · ` : ''}{spec.tempReadings.map(r => `${r.temp}°C`).join(' · ')} — {spec.tempReadings.length} reading(s){spec.excursion ? ' · ⚠ excursion state: crimson marker' : ` · all within ${windowLabel} safe band`}</div>

      {!handling.ok && (
        <div className="action-box handling-flag-card" data-testid="handling-flag-card">
          <h4>⚠ System Handling Flag — human decision required</h4>
          <p className="small" style={{marginTop:0}}>System flag only — Lab Technician or Pathologist decides accept or reject.</p>
          {handling.flags.map((f, i) => (
            <p key={`${f.code}-${i}`} className="small" style={{margin:'4px 0'}}>
              <strong>{f.code}</strong> · {f.message}<br/>
              <span className="muted">Required lab action: {f.labAction}</span>
            </p>
          ))}
        </div>
      )}

      {/* ---- contextual actions ---- */}
      {!spec.preSealConfirmed && spec.status==='COLLECTED' && role === 'collector' && (
        <div className="action-box"><h4>Confirm pre-seal check (PHC collector — recollected tube)</h4>
          <p>Confirm volume ≥ {D.MIN_VOLUME_ML[spec.testType]} mL and a conditioned cold pack.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.confirmPreSeal(spec.id, preSealVol));}}>
            <label className="field"><span>Volume (mL)</span><input type="number" step="0.5" value={preSealVol} onChange={e=>setPreSealVol(e.target.value)} required/></label>
            <button className="btn btn-teal" type="submit">Confirm check &amp; seal</button>
          </form></div>
      )}
      {spec.handoffStage===0 && spec.preSealConfirmed && (
        (spec.status==='COLLECTED' && role==='collector') ||
        (spec.status==='WITH_COURIER' && role==='courier')
      ) && (
        <div className="action-box"><h4>Hand off to {spec.status==='COLLECTED' ? 'courier' : 'lab'} (TOTP)</h4>
          <p>Issue the 6-digit TOTP and read it to the receiver.</p>
          <button className="btn btn-teal btn-sm" onClick={() => act(() => S.issueOtp(spec.id))}>Issue handoff TOTP</button></div>
      )}
      {otpSession && spec.pendingOtpHash && (demoMode || (spec.handoffStage===1 && role==='collector') || (spec.handoffStage===2 && role==='courier')) && (
        <div className="action-box" style={{borderColor:'#7c4a03',background:'#fdf8ec'}}><h4>One-time OTP — read to the receiver</h4>
          <span className="big-otp">{otpSession.otp}</span>
          <p className="small">Stage {spec.handoffStage===1?'PHC → Courier':'Courier → Lab'} · valid briefly · read aloud.</p>
          {(demoMode || (role==='courier' && spec.status==='WITH_COURIER')) && (
          <div data-testid="specimen-dispatch-packet-qr" style={{marginTop:10}}>
            <RealQR payload={dispatchQrFor(spec, { ledger: allEvents, signKey: S.auth?.routeKeyHex || null, dispatcher: S.auth?.user?.name || D.ROLES[S.state.role].actor })} size={260} label={`Dispatch packet QR for ${spec.id}`}/>
            <span className="small muted" style={{display:'block',marginTop:4}}>v:2 dispatch packet · {spec.phc} → {spec.assignedLab} · {tempBandFor(spec)}</span>
          </div>
          )}
        </div>
      )}
      {spec.pendingOtpHash && spec.handoffStage>0 && ((spec.handoffStage===1 && role==='courier') || (spec.handoffStage===2 && role==='labtech')) && (
        <div className="action-box"><h4>Accept handoff (stage {spec.handoffStage}: {spec.handoffStage===1?'PHC → Courier':'Courier → Lab'})</h4>
          <p>Enter the OTP from the sender to accept custody.</p>
          {scanOk && scanOk.payload?.v === 2 && (
            <div className="packet-verify-card" data-testid="specimen-packet-card" style={{ border: '1px solid #a7f3d0', background: '#f4faf8', borderRadius: 10, padding: '10px 12px', margin: '4px 0 10px' }}>
              <strong>Dispatch Packet {scanOk.payload.pkg}</strong> · signature valid
              <div className="small" style={{ marginTop: 6, lineHeight: 1.6 }}>
                <div><strong>Dispatcher:</strong> {scanOk.payload.dsp} <span className="muted">({scanOk.payload.from})</span></div>
                <div><strong>Dispatched:</strong> {fmt(scanOk.payload.dt)} · <strong>Received:</strong> {fmt(scanOk.receivedAt)} · <strong>Elapsed transit:</strong> {scanOk.elapsedHours.toFixed(1)} h</div>
                <div><strong>Destination:</strong> {scanOk.payload.to} · <strong>Expected tubes:</strong> {scanOk.payload.ids.join(', ')}</div>
              </div>
            </div>
          )}
          {scanOk && scanOk.payload?.v !== 2 && <div className="msg ok" data-testid="qr-verified-badge" style={{marginTop:0}}>✓ QR verified locally: {scanOk.payload.id} · stage {scanOk.payload.st} · signature valid · fresh counter. Now enter the spoken TOTP to complete custody.</div>}
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.acceptOtp(spec.id, otpInput, packetMeta)); setOtpInput(''); setScanOk(null);}}>
            <label className="field"><span>6-digit OTP</span><input inputMode="numeric" value={otpInput} onChange={e=>setOtpInput(e.target.value)} placeholder="e.g. 482915" required/></label>
            <button className="btn btn-teal" type="submit">Verify &amp; accept custody</button>
            <button type="button" className="btn btn-outline" data-testid="scan-qr-btn" onClick={() => setScanOpen(true)}>{spec.handoffStage===2 && role==='labtech' ? 'Verify Packet (USB / Paste)' : '📷 Scan QR / Paste Payload'}</button>
          </form>
          <ScannerModal open={scanOpen} expectedStage={spec.handoffStage} signKey={S.auth?.routeKeyHex || null}
            myFacility={S.auth?.user?.facility_id} myRole={S.auth?.user?.role || S.state.role} expectedSpecimenId={spec.id}
            onClose={() => setScanOpen(false)}
            onVerified={(text, a) => { if (a.payload?.v !== 2 && a.payload.id !== spec.id && onSelectSpecimen) onSelectSpecimen(a.payload.id); setScanOk(a); }} /></div>
      )}
      {spec.status==='WITH_COURIER' && role==='labtech' && !(spec.pendingOtpHash && spec.handoffStage===2) && (
        <div className="action-box" data-testid="lab-receive-box">
          <h4>Receive Sample at Lab (Courier → Lab)</h4>
          <div data-testid="lab-receipt-qr" style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 10 }}>
            <RealQR payload={dispatchQrPayloadFor({
              ids: [spec.id], stage: 2, dispatcher: S.auth?.user?.name || 'Lab',
              fromFacility: spec.phc, toLab: spec.assignedLab,
              dispatchTs: spec.dispatchedAt || spec.collectedAt,
              tempBand: tempBandFor(spec),
              prevHash: allEvents.length ? allEvents[allEvents.length - 1].hash : '',
              signKey: S.auth?.routeKeyHex || null,
            })} size={280} label={`Lab receipt QR ${spec.id}`} />
            <div className="small" style={{ minWidth: 170, flex: 1 }}>
              <strong>Lab Receipt QR — courier scans this</strong>
              <div><strong>Tube:</strong> <span className="hash-mono">{spec.id}</span></div>
              <div><strong>From:</strong> {spec.phc}</div>
              <div><strong>To:</strong> {spec.assignedLab}</div>
              <div><strong>Handling:</strong> {tempBandFor(spec)}</div>
            </div>
          </div>
          <p>Courier scans this QR + the tube barcode; server verifies the pair, then marks it Received.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.acceptOtp(spec.id, otpInput)); setOtpInput(''); setScanOk(null);}}>
            <label className="field"><span>Courier OTP</span><input inputMode="numeric" value={otpInput} onChange={e=>setOtpInput(e.target.value)} placeholder="6-digit OTP" required /></label>
            <button className="btn btn-teal" type="submit">Receive at Lab</button>
            <button type="button" className="btn btn-outline" data-testid="scan-qr-btn" onClick={() => setScanOpen(true)}>Verify Packet (USB / Paste)</button>
          </form>
          <ScannerModal open={scanOpen} expectedStage={2} signKey={S.auth?.routeKeyHex || null}
            myFacility={S.auth?.user?.facility_id} myRole={S.auth?.user?.role || S.state.role} expectedSpecimenId={spec.id}
            labReceipt
            onClose={() => setScanOpen(false)}
            onVerified={(text, a) => { if (a.payload?.v !== 2 && a.payload.id !== spec.id && onSelectSpecimen) onSelectSpecimen(a.payload.id); setScanOk(a); }} />
          {scanOk && scanOk.payload?.v === 2 && (
            <div className="packet-verify-card" data-testid="specimen-packet-card" style={{ border: '1px solid #a7f3d0', background: '#f4faf8', borderRadius: 10, padding: '10px 12px', margin: '10px 0 0' }}>
              <strong>Dispatch Packet {scanOk.payload.pkg}</strong> · QR + tube barcode verified
              <div className="small" style={{ marginTop: 6, lineHeight: 1.6 }}>
                <div><strong>Dispatcher:</strong> {scanOk.payload.dsp} <span className="muted">({scanOk.payload.from})</span></div>
                <div><strong>Destination:</strong> {scanOk.payload.to} · <strong>Expected tubes:</strong> {scanOk.payload.ids.join(', ')}</div>
              </div>
            </div>
          )}
          {scanOk && scanOk.payload?.v !== 2 && <div className="msg ok" data-testid="qr-verified-badge" style={{marginTop:10}}>✓ QR verified locally: {scanOk.payload.id} · stage {scanOk.payload.st} · signature valid.</div>}
        </div>
      )}
      {spec.status==='WITH_COURIER' && role==='courier' && (
        <div className="action-box"><h4>Record transit temperature reading (Courier)</h4>
          <p>This test expects <strong>{windowLabel}</strong>. An out-of-range reading permanently flags the specimen.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.recordTemp(spec.id, tempInput));}}>
            <label className="field"><span>Transit temperature °C</span><input type="number" step="0.1" value={tempInput} onChange={e=>setTempInput(e.target.value)} required/></label>
            <button className="btn btn-outline" type="submit">Record transit reading</button>
          </form></div>
      )}
      {spec.status==='RECEIVED' && role==='labtech' && (
        <div className="action-box" data-testid="arrival-temp-check"><h4><IconThermo size={17}/> Arrival Temperature Check (Lab Technician)</h4>
          <p>Expected <strong>{windowLabel}</strong>. Out-of-range permanently flags the specimen.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.recordTemp(spec.id, tempInput));}}>
            <label className="field"><span>Arrival temperature (°C)</span><input type="number" step="0.1" value={tempInput} onChange={e=>setTempInput(e.target.value)} aria-describedby="arrival-verdict" required/></label>
            <span id="arrival-verdict" data-testid="arrival-temp-verdict" className={`status ${!arrivalEntered ? '' : arrivalPass ? 'AUTHORISED' : 'REJECTED'}`} style={{padding:'10px 14px'}}>
              {!arrivalEntered ? 'Enter a temperature' : arrivalPass ? `✓ Pass — ${arrivalTemp}°C within ${windowLabel}` : `✗ Handling Excursion / Fail — ${arrivalTemp}°C outside ${windowLabel}`}
            </span>
            <button className="btn btn-teal" type="submit">Record arrival temperature</button>
          </form></div>
      )}
      {spec.status==='WITH_COURIER' && role==='courier' && (
        <div className="action-box"><h4>Report delay / breach (Courier)</h4>
          <p>Report the reason and an optional landmark. Next TOTP still proves custody.</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.reportDelay(spec.id, { reason: delayReason, landmark })); setLandmark('');}}>
            <label className="field"><span>Reason</span><select value={delayReason} onChange={e=>setDelayReason(e.target.value)}>{D.DELAY_REASONS.map(r=><option key={r}>{r}</option>)}</select></label>
            <label className="field"><span>Landmark (optional, context only)</span><input value={landmark} onChange={e=>setLandmark(e.target.value)} placeholder="e.g. near Kusumpur bridge"/></label>
            <button className="btn btn-outline" type="submit">Report delay</button>
          </form>
          {spec.delays?.length > 0 && <p className="small" style={{marginTop:8}}>{spec.delays.map(d=>`${d.reason}${d.landmark?` near ${d.landmark}`:''} (${fmt(d.t)})`).join(' · ')}</p>}
        </div>
      )}
      {spec.status==='RECEIVED' && role==='labtech' && (
        <div className="action-box"><h4>Lab QC — accept or reject (Lab Technician)</h4>
          <p>Check volume ({spec.volumeMl ?? '?'}mL), seal {spec.sealIntact ? 'intact' : 'BROKEN'} and temperature. Rejection is terminal.</p>
          <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'flex-end'}}>
            <button className="btn btn-teal" onClick={() => act(() => S.qcAccept(spec.id))}>QC accept → testing</button>
            <label className="field" style={{margin:0,flex:1,minWidth:200}}><span>Structured rejection reason</span>
              <select data-testid="rj-reason-select" value={qcReason} onChange={e=>setQcReason(e.target.value)}>
                {D.REJECTION_REASONS.map(r=><option key={r.code} value={r.code}>{r.code}: {r.reason}</option>)}
              </select></label>
            <label className="field" style={{margin:0,flex:1,minWidth:170}}><span>Bio-Medical Waste bag / disposal ref <span className="small muted">(optional)</span></span>
              <input data-testid="bmw-bag-ref" value={bmwBagRef} onChange={e=>setBmwBagRef(e.target.value)} placeholder="BMW-BAG-2026-0042" /></label>
            <button className="btn btn-red" onClick={() => act(() => S.qcReject(spec.id, qcReason, bmwBagRef))}>QC reject specimen</button>
          </div>
          {selectedRejection && (
            <div className="rj-guidance" data-testid="rj-guidance">
              <strong>{selectedRejection.code}: {selectedRejection.reason}</strong>
              <span><b>Typical cause:</b> {selectedRejection.typical_cause}</span>
              <span><b>Required follow-up:</b> {selectedRejection.required_follow_up}</span>
              <span><b>Decision maker:</b> {selectedRejection.required_decision_maker}</span>
            </div>
          )}
        </div>
      )}
      {spec.status==='REJECTED' && (
        <div className="qc-lock-card" data-testid="qc-lock-card">
          <div className="qc-lock-head">
            <strong>✗ REJECTED at QC — {spec.qc?.code ? `${spec.qc.code}: ` : ''}{spec.qc?.reason}</strong>
            <span className="locked-pill">🔒 Authorise Report: LOCKED</span>
          </div>
          <div className="small" style={{color:'#7F1D1D'}}>
            Lab Technician: {spec.qc?.by} · {fmt(spec.qc?.at)} · This barcode is terminal — structurally not “completed / tested / authorised”, ever.
            The Supervising Clinician orders recollection (new linked tube) below; patient verification on this barcode refuses any report.
          </div>
          {spec.qc?.bmwBagRef && <div className="small" data-testid="qc-bmw-ref" style={{marginTop:8,color:'#7F1D1D'}}>
            Bio-Medical Waste disposal: <strong className="hash-mono">{spec.qc.bmwBagRef}</strong> — CR-07 safe disposal logged in the QC event payload.
          </div>}
        </div>)}
      {spec.status==='QC_ACCEPTED' && role==='labtech' && (
        <div className="action-box"><h4>Enter &amp; lock result (Lab Technician)</h4>
          <p>Locking is irreversible. Only the Pathologist can authorise afterwards.</p>
          {rule && (
            <div className="lab-spec-ref" data-testid="lab-spec-reference">
              <span><b>Container</b>{rule.container || rule.container_name || '—'}</span>
              <span><b>Specimen</b>{rule.specimen_type || '—'}</span>
              <span><b>Min volume</b>{D.minVolumeFor(spec.testType)} mL</span>
              <span><b>Storage</b>{windowLabel}</span>
            </div>
          )}
          <form onSubmit={e=>{e.preventDefault(); act(()=>S.enterResult(spec.id, resultInput)); setResultInput('');}}>
            <label className="field"><span>Result (with units / reference note)</span>
              <textarea rows={3} value={resultInput} onChange={e=>setResultInput(e.target.value)} placeholder="e.g. Hb 12.1 g/dL — within reference range" required/></label>
            <button className="btn btn-teal" type="submit">Lock result</button>
          </form></div>
      )}
      {spec.status==='RESULT_LOCKED' && (
        <div className="action-box"><h4>Result locked — awaiting authorisation</h4>
          {role === 'pathologist' ? (
            <>
              {showResultValue && <p style={{color:'var(--ink)',fontSize:15}}>{spec.result}</p>}
              <p className="small">Lock hash <span className="hash-mono">{shortHash(spec.resultHash,14)}</span> · Pathologist 2FA required.</p>
              <label className="field" style={{maxWidth:240}}><span>Pathologist 2FA TOTP code</span>
                <input data-testid="path-2fa-input" inputMode="numeric" value={twoFa} onChange={e => setTwoFa(e.target.value)} placeholder="6-digit code" /></label>
              <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                <button className="btn btn-teal" onClick={() => act(() => S.authorise(spec.id, twoFa))}>Authorise report (Pathologist)</button>
                <button className="btn btn-outline" onClick={() => act(() => S.quarantine(spec.id, 'integrity concern at review'))}>Quarantine instead</button>
              </div>
            </>
          ) : (
            <p className="small" data-testid="result-locked-status">Result locked — awaiting Pathologist 2FA authorisation.</p>
          )}
        </div>
      )}
      {spec.status==='AUTHORISED' && <div className="msg ok" style={{marginTop:14}}>✓ Report authorised by {spec.authorisedBy} · {fmt(spec.authorisedAt)}. Patients can verify it in the “Patient verification” tab. {showResultValue ? `Locked result: “${spec.result}”` : resultHiddenText}</div>}
      {spec.status==='QUARANTINED' && <div className="msg err" style={{marginTop:14}}>Quarantined for recollection — this specimen must never produce a report. The decision is permanent in the ledger.</div>}
      {(S.state.role==='supervisor') && (
        <div className="action-box" style={{borderColor:'#274156',background:'#f2f6fa'}}><h4>Supervising Clinician — exception handling</h4>
          <p>Recollection creates a new linked tube. Reassignment moves a live specimen to another lab/courier.</p>
          <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'flex-end'}}>
            <button className="btn btn-teal" onClick={() => act(() => S.orderRecollection(spec.id))}>Order recollection (new tube)</button>
            <label className="field" style={{margin:0}}><span>Reassign to lab</span><select value={reLab} onChange={e=>setReLab(e.target.value)}>{D.LABS.map(l=><option key={l}>{l}</option>)}</select></label>
            <label className="field" style={{margin:0}}><span>Or new courier name</span><input value={reCourier} onChange={e=>setReCourier(e.target.value)} placeholder="e.g. Suresh (rider 2)"/></label>
            <button className="btn btn-outline" onClick={() => act(() => S.reassign(spec.id, { toLab: reLab, toCourier: reCourier }))}>Reassign</button>
          </div></div>
      )}
      {['COLLECTED','WITH_COURIER','RECEIVED','QC_ACCEPTED'].includes(spec.status) && ['labtech','pathologist','supervisor','auditor'].includes(role) && (
        <div style={{marginTop:14}}><button className="btn btn-outline btn-sm" onClick={() => act(() => S.quarantine(spec.id, spec.excursion ? 'cold-chain excursion' : 'damaged/leaking tube'))}>Quarantine specimen</button></div>
      )}

      <h4 style={{margin:'20px 0 2px'}}>Custody timeline</h4>
      <ul className="timeline">
        {events.map(ev => <li key={ev.seq}><span className="ev">{ev.type.replace(/_/g,' ')}</span> — {redactPayloadForRole(ev.payload, S.state.role)}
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
