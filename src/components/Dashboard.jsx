import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Logo, RealBarcode, RealQR, IconWifiOff, IconThermo } from './art.jsx';
import { qrPayloadFor, dispatchQrPayloadFor, nextHandoffStage, assessQrPayload } from '../lib/codes.js';
import { ScannerModal, PrintLabelModal, JudgeGuide } from './tools.jsx';
import { DemoDrawer } from './AuthScreen.jsx';
import { useStore, DEMO_LOGIN, SERVER_ROLE, demoModeFromClient } from '../lib/store.jsx';
import { useI18n, LangSwitcher, useDateFmt } from '../lib/i18n.jsx';
import { canUseDiagnosticChecklist, checklistApplies, checklistProgress } from '../lib/diagnosticChecklist.js';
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
  PHC_STAFF: 'field', COURIER: 'field', LAB_TECH: 'verification',
  PATHOLOGIST: 'verification', SUPERVISOR_MO: 'oversight', DISTRICT_ADMIN: 'oversight',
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
const BLOOD_GROUPS = ['Unknown', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const emptyPatientForm = () => ({
  name:'', age:'', dob:'', sex:'', phone:'', familyPhone:'', useFamilyPhone:false,
  village:'', bloodGroup:'Unknown', abhaId:'', preferredLanguage:'', noticePreference:'', guardianName:'', consent:false,
});
const last4 = v => String(v || '').replace(/\D/g, '').slice(-4);
/** CR-08: non-blocking amber note when a catalog facility's registration is lapsed/unclear.
 *  Returns { key, vars } for i18n or null. */
function facilityRegistrationNote(name) {
  const f = D.REFERENCE_FACILITIES.find(x => x.facility_name === name);
  if (!f) return null;
  const status = String(f.registration_status || '');
  if (/^lapsed/i.test(status)) return { key: 'dash.facility.lapsed', vars: { detail: /\((.+)\)/.exec(status)?.[1] || '' } };
  if (/^unclear|pending/i.test(status)) return { key: 'dash.facility.unclear' };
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
const patientRichMeta = (p, t, { includeReference = false } = {}) => {
  if (!p) return [];
  const bits = [];
  if (p.sourceToken) bits.push(p.sourceToken);
  const age = Number(p.age);
  if (p.minorStatus === 'Minor' || (Number.isFinite(age) && age < 18 && p.minorStatus !== 'Adult')) {
    bits.push(p.guardianName ? t('dash.patient.minorGuardian', { name: p.guardianName }) : t('dash.patient.minor'));
  }
  if (p.preferredLanguage) bits.push(p.preferredLanguage);
  if (p.noticePreference) bits.push(p.noticePreference);
  if (p.abhaStatus) bits.push(t('dash.patient.abhaStatus', { status: p.abhaStatus }));
  if (includeReference && p.referenceSeed) bits.push(t('dash.patient.referencePanel'));
  return bits;
};

/** CLSI CR-15 pseudonymous second identifier (never the patient name). */
const patientSecondId = (p, t) => {
  if (!p) return t('dash.patient.secondIdNotCached');
  const ageSex = [p.age, p.sex].filter(Boolean).join('');
  const phone4 = last4(p.phone);
  return [ageSex || null, phone4 ? `••••${phone4}` : null].filter(Boolean).join(' / ') || t('dash.patient.secondIdLabelPat');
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
function redactPayloadForRole(payload, role, t) {
  const roleKey = D.normalizeViewRole(role);
  let out = String(payload ?? '');
  const replaceAll = (names, label) => {
    for (const name of names) {
      if (name && out.toLowerCase().includes(name.toLowerCase())) {
        out = out.replace(new RegExp(escapeRe(name), 'gi'), label);
      }
    }
  };
  if (roleKey === 'courier') replaceAll(ALL_TEST_NAMES, t('dash.redact.sealedPackage'));
  else if (roleKey === 'auditor') replaceAll(SENSITIVE_TEST_NAMES, t('dash.redact.protectedCategory'));
  return out;
}

export default function Dashboard({ goHome }) {
  const S = useStore();
  const { t, lang } = useI18n();
  const fmt = useDateFmt();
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
  const roleLabel = t(`roles.${effectiveRole}`, null, D.ROLES[state.role].label);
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
    ? t('dash.temp.frozen', { min: selectedWindow.minC, max: selectedWindow.maxC })
    : selectedWindow.doNotRefrigerate
      ? t('dash.temp.ambientNoFridge', { min: selectedWindow.minC, max: selectedWindow.maxC, kind: selectedWindow.maxC >= 30 ? t('dash.temp.dryAmbient') : t('dash.temp.ambient') })
      : selectedWindow.minC === 2 && selectedWindow.maxC === 8
        ? t('dash.temp.coldBox')
        : t('dash.temp.controlled', { min: selectedWindow.minC, max: selectedWindow.maxC });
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
    if (!name) { S.setMsg({ kind:'err', text: t('dash.intake.errName') }); return; }
    if (name.length > 100) { S.setMsg({ kind:'err', text: t('dash.intake.errNameLong') }); return; }
    if (!npForm.age && !npForm.dob) { S.setMsg({ kind:'err', text: t('dash.intake.errAgeOrDob') }); return; }
    if (npForm.age && (!Number.isFinite(Number(npForm.age)) || Number(npForm.age) < 0 || Number(npForm.age) > 120)) {
      S.setMsg({ kind:'err', text: t('dash.intake.errAgeRange') }); return;
    }
    if (!npForm.sex) { S.setMsg({ kind:'err', text: t('dash.intake.errSex') }); return; }
    if (!npForm.phone.trim()) { S.setMsg({ kind:'err', text: t('dash.intake.errPhone') }); return; }
    if (!npForm.village.trim()) { S.setMsg({ kind:'err', text: t('dash.intake.errVillage') }); return; }
    if (abha && abha.length !== 14) { S.setMsg({ kind:'err', text: t('dash.intake.errAbha') }); return; }
    if (minor && !npForm.guardianName.trim()) { S.setMsg({ kind:'err', text: t('dash.intake.errGuardian') }); return; }
    if (!npForm.consent) { S.setMsg({ kind:'err', text: t('dash.intake.errConsent') }); return; }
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
      ...(effectiveRole === 'PHC_STAFF' ? [['collect', t('dash.tab.collect')]] : []),
      ['specimens', t('dash.tab.specimens')],
      ...(isOversightRole || showOps ? [['oversight', t('dash.tab.oversight')]] : []),
      ['ledger', t('dash.tab.ledger')],
      ['verify', t('dash.tab.verify')],
    ];
  } else if (effectiveRole === 'PHC_STAFF') {
    tabs = [['collect', t('dash.tab.collect')], ['specimens', t('dash.tab.specimens')], ['verify', t('dash.tab.verify')]];
    if (showOps) tabs.push(['ledger', t('dash.tab.ledger')], ['oversight', t('dash.tab.ops')]);
  } else if (effectiveRole === 'COURIER') {
    tabs = [['specimens', t('dash.tab.specimens')]];
    if (showOps) tabs.push(['ledger', t('dash.tab.ledger')], ['oversight', t('dash.tab.ops')]);
  } else if (['LAB_TECH','PATHOLOGIST'].includes(effectiveRole)) {
    tabs = [['specimens', t('dash.tab.specimens')], ['verify', t('dash.tab.verify')]];
    if (showOps) tabs.push(['ledger', t('dash.tab.ledger')], ['oversight', t('dash.tab.ops')]);
  } else {
    tabs = [['oversight', t('dash.tab.oversight')], ['specimens', t('dash.tab.specimens')], ['verify', t('dash.tab.verify')]];
    if (showOps) tabs.push(['ledger', t('dash.tab.ledger')]);
  }
  const defaultTab = effectiveRole === 'PHC_STAFF' ? 'collect' : isOversightRole ? 'oversight' : 'specimens';

  const act = (fn) => { try { fn(); } catch { /* message already shown */ } };

  const totalSpecimens = state.specimens.length;
  const withCourier = state.specimens.filter(s => s.status === 'WITH_COURIER').length;
  const rejected = state.specimens.filter(s => s.status === 'REJECTED').length;
  const excursions = state.specimens.filter(s => s.excursion).length;
  const stats = effectiveRole === 'COURIER'
    ? [[t('dash.stat.inTransit'), withCourier], [t('dash.stat.pendingSync'), pending], [t('dash.stat.delivered'), state.specimens.filter(s => s.receivedAt).length], [t('dash.stat.delayReports'), state.specimens.reduce((n, s) => n + (s.delays?.length || 0), 0)]]
    : ['LAB_TECH', 'PATHOLOGIST'].includes(effectiveRole)
      ? [[t('dash.stat.received'), state.specimens.filter(s => s.receivedAt).length], [t('dash.stat.awaitingQc'), state.specimens.filter(s => s.status === 'RECEIVED').length], [t('dash.stat.awaitingAuth'), state.specimens.filter(s => s.status === 'RESULT_LOCKED').length], [t('dash.stat.authorised'), state.specimens.filter(s => s.status === 'AUTHORISED').length]]
      : [[t('dash.stat.specimens'), totalSpecimens], [t('dash.stat.pendingSync'), pending], [t('dash.stat.qcRejected'), rejected], [t('dash.stat.coldFlags'), excursions]];
  const pageTitle = tabs.find(([k]) => k === tab)?.[1] || t('dash.workspace');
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
            <span className="hash-mono">{authUser?.facility_code || t('dash.noFacilityCode')}</span>
          </div>
        </div>
        <nav className="app-nav" aria-label={t('dash.navAria')}>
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
          <span className="device-badge" data-testid="device-bound-badge" title={t('dash.deviceBoundTitle', { id: S.auth?.deviceId || 'local' })}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="5" y="10" width="14" height="10" rx="2" />
              <path d="M8 10V7a4 4 0 0 1 8 0v3" />
            </svg>
            <span>{t('dash.deviceBound')}</span>
            {S.auth?.deviceId && S.auth.deviceId.length > 4 && <span className="device-suffix">· {S.auth.deviceId.slice(-4)}</span>}
          </span>
          {S.auth?.offline && <span className="status COLLECTED">{t('auth.api.offlineCached')}</span>}
          <div className="app-sidebar-actions">
            <button className="btn btn-outline btn-sm sidebar-action-btn" data-testid="profile-btn" onClick={() => setShowProfile(true)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="8" r="3.5" />
                <path d="M5 20c0-3.5 3.1-5.5 7-5.5s7 2 7 5.5" />
              </svg>
              {t('dash.profileBtn')}
            </button>
            <button className="btn btn-outline btn-sm sidebar-action-btn sidebar-signout" data-testid="sign-out-btn" onClick={() => S.signOut()}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14 4h5v16h-5" />
                <path d="M10 8l-4 4 4 4" />
                <path d="M6 12h9" />
              </svg>
              {t('dash.signOut')}
            </button>
          </div>
        </div>
      </aside>
      {sidebarOpen && <button className="app-sidebar-backdrop" type="button" aria-label={t('dash.closeNav')} onClick={() => setSidebarOpen(false)} />}

      <div className="app-main">
        <header className="app-topbar">
          <button className="app-menu-btn" type="button" aria-label={t('dash.openNav')} onClick={() => setSidebarOpen(v => !v)}>☰</button>
          <div className="app-page-title">
            <h1>{pageTitle}</h1>
            <span>{roleLabel} · {facility}</span>
          </div>
          <div className="app-top-actions">
            <LangSwitcher className="topbar-lang" />
            {demoMode ? (
              <button className="online-toggle" onClick={() => S.setOnline(!state.online)} title={t('dash.onlineToggleTitle')}>
                <span className={`online-dot${state.online?'':' off'}`}/>{state.online ? t('dash.online') : t('dash.offline')} — {t('dash.tapToToggle')}
              </button>
            ) : (
              <span className={`online-pill${state.online ? '' : ' off'}`} data-testid="connectivity-pill">
                <span className={`online-dot${state.online?'':' off'}`}/>{state.online ? t('dash.online') : t('dash.offlineQueued')}
              </span>
            )}
            <button className="btn btn-teal btn-sm" disabled={!state.online} onClick={() => act(() => S.sync())}>
              {t('dash.syncNow')}{pending ? ` (${pending})` : ''}
            </button>
            {demoMode && <button className="btn btn-outline btn-sm" onClick={() => { S.resetDemo(); setSelectedId('BC-00408'); setChainReport(null); }}>{t('dash.resetDemo')}</button>}
            <button className={`btn btn-outline btn-sm${showOps ? ' active' : ''}`} data-testid="ops-toggle" aria-expanded={showOps} onClick={toggleOps}>
              ⚙ {t('dash.tab.ops')} {showOps ? '▲' : '▼'}
            </button>
          </div>
        </header>

        <main className="dash app-workspace">
          {!state.online && <div className="banner offline"><IconWifiOff size={19}/> {demoMode ? t('dash.bannerOfflineDemo') : t('dash.bannerOfflineProd')}</div>}
          {!chain.ok && <div className="banner broken">⚠ {t('dash.bannerIntegrity', { seq: chain.atSeq, reason: chain.reason })}</div>}
          {demoMode && chain.ok && state.ledger.length > 0 && <div className="banner ok">{t('dash.bannerChainOkPrefix', { count: chain.count })} (<span className="hash-mono">{shortHash(state.ledger[state.ledger.length-1].hash,12)}</span>)</div>}
          {S.msg && <div className={`msg ${S.msg.kind}`}>{S.msg.text}</div>}

          {demoMode && <JudgeGuide S={S} setTab={setTab} selectSpecimen={(id) => { setSelectedId(id); }} />}

          {demoMode && <div className="dash-flows" data-testid="primary-flows">
            {canCollect && <div className={`flow-card${tab==='collect' ? ' active' : ''}`}>
              <span className="flow-num">1</span>
              <div className="flow-copy">
                <strong>{t('dash.flow.phcTitle')}</strong>
                <span className="small muted">{t('dash.flow.phcSub')} · <span className="hash-mono">BC-xxxx</span> {t('dash.flow.barcodeQrOtp')}</span>
                <div className="flow-actions"><button className="btn btn-teal btn-sm" data-testid="flow-phc" onClick={openPhcFlow}>{t('dash.flow.startCollection')}</button></div>
              </div>
            </div>}
            {canLab && <div className={`flow-card${tab==='specimens' && ['labtech','pathologist'].includes(state.role) ? ' active' : ''}`}>
              <span className="flow-num">2</span>
              <div className="flow-copy">
                <strong>{t('dash.flow.labTitle')}</strong>
                <span className="small muted">{t('dash.flow.labSub')}</span>
                <div className="flow-actions">
                  <button className="btn btn-teal btn-sm" data-testid="flow-lab" onClick={openLabFlow}>{t('dash.flow.openLab')}</button>
                  <button className="btn btn-outline btn-sm" data-testid="flow-pathologist" onClick={openPathologistFlow}>{t('dash.flow.pathologist2fa')}</button>
                </div>
              </div>
            </div>}
            <div className={`flow-card${tab==='verify' ? ' active' : ''}`}>
              <span className="flow-num">3</span>
              <div className="flow-copy">
                <strong>{t('dash.flow.patientTitle')}</strong>
                <span className="small muted">{t('dash.flow.patientPublic')} <span className="hash-mono">BC-xxxx</span> + <span className="hash-mono">PAT-xxxx</span> {t('dash.flow.patientLookup')}</span>
                <div className="flow-actions"><button className="btn btn-teal btn-sm" data-testid="flow-patient" onClick={openPatientFlow}>{t('dash.flow.trackSample')}</button></div>
              </div>
            </div>
          </div>}

          <div className="stats app-stats">{stats.map(([l,n]) => <div className="stat" key={l}><div className="n">{n}</div><div className="l">{l}</div></div>)}</div>

          {canUseDiagnosticChecklist(state.role) && S.diagQueue.length > 0 && (
            <div className="banner diag-queue" data-testid="diag-queue-banner">
              <span>{t('checklist.queueBanner', { count: S.diagQueue.length })}</span>
              <span className="diag-queue-items">
                {S.diagQueue.slice(0, 6).map(({ spec: s, progress: p }) => (
                  <button key={s.id} type="button" className="btn btn-outline btn-sm" onClick={() => { setSelectedId(s.id); setTab('specimens'); }}>
                    {D.visibleTestLabel(s, state.role)} · {p.done}/{p.total}
                  </button>
                ))}
              </span>
            </div>
          )}

        {tab === 'collect' && (
          <div className="grid2">
            <div>
            <form className="panel" onSubmit={e => {
              e.preventDefault();
              if (!cForm.patCode) { S.setMsg({ kind:'err', text: t('dash.collect.errPatientFirst') }); return; }
              if (requiresSpecificConsent && !cForm.hivConsent) { S.setMsg({ kind:'err', text: t('dash.collect.errHivConsent') }); return; }
              act(() => {
                const out = S.collect({ ...cForm, patientAgeYears: selectedPatient?.age, recollectionOf: cForm.recollectionOf || undefined });
                setCollectedResult(out.specimen);
                setSelectedId(out.specimen.id);
              });
            }}>
              <h3>{t('dash.collect.title')}</h3>
              <p className="small">{t('dash.collect.intro')} <span className="hash-mono">PAT-XXX-XXXXX</span>; {t('dash.collect.intro2')}</p>
              <div className="field patient-field">
                <span>{t('dash.collect.patientLabel')} <span className="hash-mono">PAT-…</span></span>
                <div className="patient-tabs" role="tablist" aria-label={t('dash.collect.patientTabsAria')}>
                  <button type="button" role="tab" id="patient-tab-existing" aria-selected={patientTab==='existing'}
                    aria-controls="patient-panel-existing" data-testid="patient-tab-existing"
                    className={`patient-tab${patientTab==='existing' ? ' active' : ''}`}
                    onClick={() => { setPatientTab('existing'); setComboOpen(true); }}>
                    {t('dash.collect.existingPatient')}
                  </button>
                  <button type="button" role="tab" id="patient-tab-new" aria-selected={patientTab==='new'}
                    aria-controls="patient-panel-new" data-testid="patient-tab-new"
                    className={`patient-tab${patientTab==='new' ? ' active' : ''}`}
                    onClick={() => setPatientTab('new')}>
                    {t('dash.collect.newPatient')}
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
                          placeholder={t('dash.collect.searchPlaceholder')} />
                        <span className="combobox-caret" aria-hidden="true">▾</span>
                      </div>
                      <button type="button" className="btn btn-outline btn-sm" data-testid="new-patient-btn" onClick={() => { setPatientTab('new'); setComboOpen(false); }}>{t('dash.collect.newPatientBtn')}</button>
                    </div>
                    {comboOpen && (
                      <ul className="patient-options" data-testid="patient-options" id="patient-listbox" role="listbox" aria-label={t('dash.collect.matchingPatients')}>
                        {patientMatches.length ? patientMatches.map((p, idx) => {
                          const full = canSeeFullName ? (p.name || '') : '';
                          const shown = full || p.maskedName || t('dash.collect.pseudonymisedRecord');
                          const rich = patientRichMeta(p, t);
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
                        }) : <li className="patient-option-empty">{t('dash.collect.noMatch')} <strong>{t('dash.collect.newPatientBtn')}</strong> {t('dash.collect.forFirstRegistration')}</li>}
                      </ul>
                    )}
                    {selectedPatient
                      ? <div className="patient-selected-card" data-testid="patient-selected">
                          <div className="patient-selected-main">
                            <div className="patient-selected-name">{canSeeFullName ? (selectedPatient.name || selectedPatient.maskedName || t('dash.collect.pseudonymisedRecord')) : (selectedPatient.maskedName || t('dash.collect.pseudonymisedRecord'))}</div>
                            <div className="patient-selected-meta">
                              <span className="pid-badge">{selectedPatient.code}</span>
                              <span>{patientMeta(selectedPatient)}</span>
                            </div>
                            {patientRichMeta(selectedPatient, t, { includeReference: true }).length > 0 && (
                              <div className="patient-selected-detail small muted" data-testid="patient-selected-details" style={{marginTop:4}}>
                                {patientRichMeta(selectedPatient, t, { includeReference: true }).join(' · ')}
                              </div>
                            )}
                          </div>
                          <button type="button" className="btn btn-outline btn-sm" data-testid="change-patient-btn" onClick={changePatient}>{t('common.change')}</button>
                        </div>
                      : <div className="small muted" style={{marginTop:6}}>{t('dash.collect.noPatientSelected')}</div>}
                    {pendingRecollection && (
                      <div className="banner recollection-banner" data-testid="pending-recollection-banner">
                        <span>{t('dash.collect.pendingRecollection')} <strong className="hash-mono">{pendingRecollection.id}</strong> — {t('dash.collect.linkThisNewSampleQ')}</span>
                        <button type="button" className="btn btn-outline btn-sm" data-testid="link-recollection-btn"
                          onClick={() => setCForm(f => ({ ...f, recollectionOf: pendingRecollection.id }))}>
                          {cForm.recollectionOf === pendingRecollection.id ? t('dash.collect.linkedToNewSample') : t('dash.collect.linkThisNewSample')}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {patientTab === 'new' && (
                  <div id="patient-panel-new" role="tabpanel" aria-labelledby="patient-tab-new" className="patient-pane new-patient-inline" data-testid="new-patient-panel"
                    onKeyDown={e => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); e.stopPropagation(); submitNewPatient(); } }}>
                    <p className="small muted">{t('dash.intake.dpdpIntro')}</p>
                    <div className="intake-grid">
                      <label className="field"><span>{t('dash.intake.fullName')} <em className="req">*</em></span>
                        <input data-testid="new-patient-name" maxLength={100} value={npForm.name}
                          onChange={e => setNpForm({ ...npForm, name:e.target.value })}
                          placeholder={t('dash.intake.namePlaceholder')} required /></label>
                      <label className="field"><span>{t('dash.intake.ageYears')} <em className="req">*</em></span>
                        <input data-testid="new-patient-age" type="number" min="0" max="120" value={npForm.age}
                          onChange={e => setNpForm({ ...npForm, age:e.target.value })} placeholder="e.g. 34" required /></label>
                      <label className="field"><span>{t('dash.intake.dob')}</span>
                        <input data-testid="new-patient-dob" type="date" value={npForm.dob}
                          onChange={e => setNpForm({ ...npForm, dob:e.target.value })} /></label>
                      <label className="field"><span>{t('dash.intake.sex')} <em className="req">*</em></span>
                        <select data-testid="new-patient-sex" value={npForm.sex} onChange={e => setNpForm({ ...npForm, sex:e.target.value })} required>
                          <option value="">{t('dash.intake.select')}</option>
                          <option value="F">{t('dash.intake.sexF')}</option>
                          <option value="M">{t('dash.intake.sexM')}</option>
                          <option value="Other">{t('dash.intake.sexOther')}</option>
                        </select></label>
                      <label className="field"><span>{t('dash.intake.mobile')} <em className="req">*</em> <span className="small muted">({t('dash.intake.mayRepeat')})</span></span>
                        <input data-testid="new-patient-phone" inputMode="tel" value={npForm.phone}
                          onChange={e => setNpForm({ ...npForm, phone:e.target.value })} placeholder="+91…" required /></label>
                      <label className="field"><span>{t('dash.intake.village')} <em className="req">*</em></span>
                        <input data-testid="new-patient-village" value={npForm.village}
                          onChange={e => setNpForm({ ...npForm, village:e.target.value })} placeholder="e.g. Kusumpur" required /></label>
                      <label className="field"><span>{t('dash.intake.bloodGroup')} <span className="small muted">({t('dash.intake.optionalDefaultUnknown')})</span></span>
                        <select data-testid="new-patient-blood" value={npForm.bloodGroup} onChange={e => setNpForm({ ...npForm, bloodGroup:e.target.value })}>
                          {BLOOD_GROUPS.map(b => <option key={b} value={b}>{b === 'Unknown' ? t('dash.intake.unknownBlood') : b}</option>)}
                        </select></label>
                      <label className="field"><span>{t('dash.intake.abhaId')} <span className="small muted">({t('dash.intake.optional14Digits')})</span></span>
                        <input data-testid="new-patient-abha" inputMode="numeric" maxLength={14} value={npForm.abhaId}
                          onChange={e => setNpForm({ ...npForm, abhaId:e.target.value.replace(/\D/g, '').slice(0, 14) })} placeholder="12345678901234" /></label>
                      <label className="field"><span>{t('dash.intake.preferredLanguage')} <span className="small muted">({t('common.optional')})</span></span>
                        <select data-testid="new-patient-language" value={npForm.preferredLanguage} onChange={e => setNpForm({ ...npForm, preferredLanguage:e.target.value })}>
                          <option value="">{t('dash.intake.notSpecified')}</option>
                          <option value="Hindi">{t('dash.intake.langHindi')}</option>
                          <option value="Chhattisgarhi">{t('dash.intake.langChhattisgarhi')}</option>
                          <option value="Marathi">{t('dash.intake.langMarathi')}</option>
                          <option value="English">{t('dash.intake.langEnglish')}</option>
                          <option value="Other">{t('dash.intake.sexOther')}</option>
                        </select></label>
                      <label className="field"><span>{t('dash.intake.noticePreference')} <span className="small muted">({t('dash.intake.dpdpConsentNotice')})</span></span>
                        <select data-testid="new-patient-notice" value={npForm.noticePreference} onChange={e => setNpForm({ ...npForm, noticePreference:e.target.value })}>
                          <option value="">{t('dash.intake.notSpecified')}</option>
                          <option value="Spoken">{t('dash.intake.noticeSpoken')}</option>
                          <option value="Written Local Script">{t('dash.intake.noticeWritten')}</option>
                          <option value="Guardian">{t('dash.intake.noticeGuardian')}</option>
                        </select></label>
                    </div>
                    {npIsMinor && (
                      <label className="field"><span>{t('dash.intake.guardianName')} <em className="req">*</em></span>
                        <input data-testid="new-patient-guardian" value={npForm.guardianName}
                          onChange={e => setNpForm({ ...npForm, guardianName:e.target.value })} placeholder={t('dash.intake.guardianPlaceholder')} required /></label>
                    )}
                    <label className="checkrow"><input data-testid="new-patient-family-phone-toggle" type="checkbox" checked={npForm.useFamilyPhone}
                      onChange={e => setNpForm({ ...npForm, useFamilyPhone:e.target.checked })} />
                      <span>{t('dash.intake.familyPhonePrefix')} <strong>{t('dash.intake.familyPhone')}</strong> {t('dash.intake.familyPhoneSuffix')}</span></label>
                    {npForm.useFamilyPhone && (
                      <label className="field"><span>{t('dash.intake.familyPhoneOptional')}</span>
                        <input data-testid="new-patient-family-phone" inputMode="tel" value={npForm.familyPhone}
                          onChange={e => setNpForm({ ...npForm, familyPhone:e.target.value })} placeholder="+91…" /></label>
                    )}
                    {duplicatePatient && (
                      <div className="banner duplicate-warning" data-testid="duplicate-warning">
                        <span>{t('dash.intake.duplicatePrefix')} <strong>{canSeeFullName ? (duplicatePatient.name || duplicatePatient.maskedName) : duplicatePatient.maskedName}</strong> ({duplicatePatient.code}, {patientMeta(duplicatePatient)}). {t('dash.intake.duplicateSuffix')}</span>
                        <button type="button" className="btn btn-outline btn-sm" data-testid="use-existing-btn"
                          onClick={() => { choosePatient(duplicatePatient); setNpForm(emptyPatientForm()); }}>{t('dash.intake.useExisting')}</button>
                      </div>
                    )}
                    <label className="checkrow"><input data-testid="new-patient-consent" type="checkbox" checked={npForm.consent}
                      onChange={e => setNpForm({ ...npForm, consent:e.target.checked })} />
                      <span>{npIsMinor ? t('dash.intake.consentMinor') : t('dash.intake.consentAdult')}</span></label>
                    <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                      <button className="btn btn-teal" type="button" data-testid="create-patient-btn" onClick={submitNewPatient}>{t('dash.intake.createSelect')}</button>
                      <button className="btn btn-outline" type="button" onClick={() => { setPatientTab('existing'); setNpForm(emptyPatientForm()); }}>{t('common.cancel')}</button>
                    </div>
                  </div>
                )}
              </div>
              <label className="field"><span>{t('dash.collect.testType')}</span>
                <select data-testid="test-type-select" value={cForm.testType} onChange={e=>setCForm({...cForm,testType:e.target.value,hivConsent:false})}>
                  <optgroup label={t('dash.collect.commonRural')}>
                    {commonTestNames.map(tn => <option key={tn} value={tn}>{D.TEST_TYPE_LABELS?.[tn] || tn} — {tn}</option>)}
                  </optgroup>
                  <optgroup label={t('dash.collect.allReferenceTests')}>
                    {otherReferenceTests.map(tn => <option key={tn.test_id} value={tn.test_name}>{tn.test_name} — {tn.discipline}</option>)}
                  </optgroup>
                </select></label>
              <label className="field"><span>{t('dash.collect.collectingFacility')}</span>
                <select value={cForm.phc} onChange={e=>setCForm({...cForm,phc:e.target.value})}>{facilityOptions.map(f=><option key={f}>{f}</option>)}</select>
                {facilityRegistrationNote(cForm.phc) && <span className="facility-status-note" data-testid="facility-status-note">⚠ {t(facilityRegistrationNote(cForm.phc).key, facilityRegistrationNote(cForm.phc).vars)}</span>}</label>
              <label className="field"><span>{t('dash.collect.volumeLabel', { min: selectedMinVolume ?? '—' })}{isMinorPatient ? t('dash.collect.paediatricNote') : ''}</span>
                <input type="number" step="0.1" min="0" value={cForm.volumeMl} onChange={e=>setCForm({...cForm,volumeMl:e.target.value})} required/>
                {selectedRule?.recommended_volume_ml && <span className="small muted" style={{display:'block',marginTop:4}}>{t('dash.collect.recommendedVolume', { volume: selectedRule.recommended_volume_ml, unit: selectedRule.volume_unit || 'mL' })}</span>}</label>
              <label className="field"><span>{t('dash.collect.assignedLab')}</span>
                <select value={cForm.assignedLab} onChange={e=>setCForm({...cForm,assignedLab:e.target.value})}>{labOptions.map(l=><option key={l}>{l}</option>)}</select>
                {facilityRegistrationNote(cForm.assignedLab) && <span className="facility-status-note" data-testid="lab-status-note">⚠ {t(facilityRegistrationNote(cForm.assignedLab).key, facilityRegistrationNote(cForm.assignedLab).vars)}</span>}</label>
              <label className="field"><span>{t('dash.collect.packTemp', { min: selectedWindow.minC, max: selectedWindow.maxC })}</span>
                <input type="number" step="0.1" value={cForm.packTemp} onChange={e=>setCForm({...cForm,packTemp:e.target.value})} required/></label>
              <label className="checkrow"><input type="checkbox" checked={cForm.sealIntact} onChange={e=>setCForm({...cForm,sealIntact:e.target.checked})}/>
                <span>{t('dash.collect.preSeal1')}</span></label>
              <label className="checkrow"><input type="checkbox" checked={cForm.coldPackOk} onChange={e=>setCForm({...cForm,coldPackOk:e.target.checked})}/>
                <span>{t('dash.collect.preSeal2')} {selectedWindow.doNotRefrigerate
                  ? t('dash.collect.preSeal2Ambient', { min: selectedWindow.minC, max: selectedWindow.maxC })
                  : selectedWindow.maxC <= 0
                    ? t('dash.collect.preSeal2Frozen', { min: selectedWindow.minC, max: selectedWindow.maxC })
                    : t('dash.collect.preSeal2Cold', { min: selectedWindow.minC, max: selectedWindow.maxC })}</span></label>
              {requiresSpecificConsent && (
                <label className="checkrow" data-testid="hiv-consent-row"><input type="checkbox" data-testid="hiv-consent-check" checked={cForm.hivConsent}
                  onChange={e=>setCForm({...cForm,hivConsent:e.target.checked})} required/>
                  <span><strong>{t('dash.collect.hivConsent')}</strong> {t('dash.collect.hivConsentSuffix')}</span></label>
              )}
              <label className="checkrow" data-testid="clsi-id-row"><input type="checkbox" data-testid="clsi-id-check" checked={clsiIdConfirmed}
                onChange={e=>setClsiIdConfirmed(e.target.checked)}/>
                <span>{t('dash.collect.clsiPrefix')} <span className="hash-mono">{cForm.patCode || 'PAT-…'}</span> + {patientSecondId(selectedPatient, t)} ({t('dash.collect.clsiNoName')}</span></label>
              <button className="btn btn-teal" type="submit">{t('dash.collect.generateBarcode')}</button>
              {demoMode && state.role !== 'collector' && <p className="small" style={{marginTop:10}}>{t('dash.collect.demoNotePrefix')} <strong>{t(`demoRole.${state.role}`, null, D.ROLES[state.role].label)}</strong> — {t('dash.collect.demoNoteSuffix')}</p>}
            </form>
            </div>
            {!collectedResult ? (
              <div className="panel prep-panel" data-testid="preparation-guide">
                <h3>{t('dash.prep.title')}</h3>
                <p className="small muted">{t('dash.prep.sub')}</p>
                {selectedRule ? (
                  <>
                    <div className="prep-section">
                      <h4>{t('dash.prep.tubeAdditive')}</h4>
                      <div className="prep-tube-line">
                        <strong>{selectedRule.container || selectedRule.container_name || '—'}</strong>
                        {selectedRule.cap_colour && <span className="cap-badge">{selectedRule.cap_colour}</span>}
                      </div>
                      {selectedRule.order_of_draw_position && <p className="small">{t('dash.prep.orderOfDraw')}: {selectedRule.order_of_draw_position}</p>}
                      {selectedRule.mix_invert && <p className="small">{selectedRule.mix_invert}</p>}
                    </div>
                    <div className="prep-grid">
                      <div className="prep-metric"><span>{t('dash.prep.requiredVolume')}</span><strong>{selectedMinVolume ?? '—'} mL</strong><small>{isMinorPatient ? t('dash.prep.paediatricMin') : t('dash.prep.adultMin')}</small></div>
                      <div className="prep-metric"><span>{t('dash.prep.transport')}</span><strong className={selectedWindow.doNotRefrigerate ? 'prep-temp-warning' : ''}>{tempGuideLabel}</strong>{selectedRule.recommended_volume_ml && <small>{t('dash.prep.recommendedCollect', { volume: selectedRule.recommended_volume_ml, unit: selectedRule.volume_unit || 'mL' })}</small>}</div>
                    </div>
                    {(selectedRule.light_protection && !/^no$/i.test(selectedRule.light_protection)) || selectedRule.timing_requirement || selectedRule.documented_substitution ? (
                      <div className="prep-notes">
                        {selectedRule.light_protection && !/^no$/i.test(selectedRule.light_protection) && <p><strong>{t('dash.prep.lightProtection')}:</strong> {selectedRule.light_protection}</p>}
                        {selectedRule.timing_requirement && <p><strong>{t('dash.prep.timing')}:</strong> {selectedRule.timing_requirement}</p>}
                        {selectedRule.documented_substitution && <p><strong>{t('dash.prep.substitution')}:</strong> {selectedRule.documented_substitution}</p>}
                      </div>
                    ) : null}
                    <div className="prep-checklist" data-testid="prep-readiness">
                      <div className={selectedPatient ? 'done' : ''}><span>{selectedPatient ? '✓' : '○'}</span> {t('dash.prep.chkPatient')}</div>
                      <div className={prepVolumeOk ? 'done' : ''}><span>{prepVolumeOk ? '✓' : '○'}</span> {t('dash.prep.chkVolume', { min: selectedMinVolume ?? '—' })}</div>
                      <div className={prepTempOk ? 'done' : ''}><span>{prepTempOk ? '✓' : '○'}</span> {t('dash.prep.chkTemp', { min: selectedWindow.minC, max: selectedWindow.maxC })}</div>
                      <div className={prepSealsOk ? 'done' : ''}><span>{prepSealsOk ? '✓' : '○'}</span> {t('dash.prep.chkSeals')}</div>
                    </div>
                  </>
                ) : <p className="muted">{t('dash.prep.selectTest')}</p>}
              </div>
            ) : (
              <div className="panel collected-panel" data-testid="collected-tube-card">
                <h3>{t('dash.collected.title')}</h3>
                <p className="small muted">{t('dash.collected.sub')}</p>
                <div className="label-card collected-label">
                  <RealBarcode text={collectedSpecimen.id} height={48}/>
                  <div className="hash-mono" style={{fontWeight:800,marginTop:6}}>{collectedSpecimen.id} · {collectedSpecimen.patCode}</div>
                  <div className="small muted" style={{marginTop:4}}>{collectedSpecimen.testType} · {collectedSpecimen.phc} · {collectedSpecimen.volumeMl} mL</div>
                </div>
                <div className="collected-actions">
                  <button className="btn btn-outline btn-sm" type="button" data-testid="print-collected-label" onClick={() => setPrintSpec(collectedSpecimen)}>🖨 {t('dash.collected.printLabel')}</button>
                  <button className="btn btn-outline btn-sm" type="button" data-testid="open-handout-slip" onClick={() => {
                    const pat = (S.patients || []).find(p => p.code === collectedSpecimen.patCode);
                    setHandout({ pid: collectedSpecimen.patCode, barcode: collectedSpecimen.id, name: pat?.name || '', testType: collectedSpecimen.testType, phc: collectedSpecimen.phc });
                  }}>{t('dash.collected.handoutSlip')}</button>
                </div>
                <button className="btn btn-teal" type="button" data-testid="generate-dispatch-otp" style={{marginTop:12}}
                  onClick={() => act(() => S.issueOtp(collectedSpecimen.id))}>
                  {S.otpSession?.specimenId === collectedSpecimen.id ? t('dash.collected.refreshQr') : t('dash.collected.readyForDispatch')}
                </button>
                {S.otpSession?.specimenId === collectedSpecimen.id && (
                  <div className="dispatch-handoff" data-testid="dispatch-handoff-card">
                    <RealQR payload={dispatchQrFor(collectedSpecimen, { ledger: state.ledger, signKey: S.auth?.routeKeyHex || null, dispatcher: authUser?.name || D.ROLES[state.role].actor })} size={260} label={t('dash.collected.dispatchQr', { id: collectedSpecimen.id })}/>
                    <div>
                      <span className="small muted">{t('dash.collected.offlineOtp')}</span>
                      <div className="big-otp">{S.otpSession.otp}</div>
                      <span className="small muted">{t('dash.collected.showPacketQr')}</span>
                    </div>
                  </div>
                )}
                <button className="btn btn-outline btn-sm" type="button" style={{marginTop:12}} onClick={() => setCollectedResult(null)}>{t('dash.collected.registerAnother')}</button>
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
                  <label className="field"><span>{t('dash.specimens.filterByStatus')}</span>
                    <select value={filter} onChange={e=>setFilter(e.target.value)}>
                      <option value="ALL">{t('dash.specimens.filterAll')}</option>{D.STATUSES.map(s=><option key={s} value={s}>{t(`status.${s}`)}</option>)}
                    </select></label>
                </div>
              )}
              {isLabRole && <div className="small muted" style={{marginBottom:10}}>{t('dash.specimens.queueLine', { queue: t(`dash.labQueue.${labQueueDef.key}`, null, labQueueDef.label), count: listSpecimens.length })}</div>}
              {listSpecimens.map(s => (
                <button key={s.id} className={`spec-item${detailSpec && detailSpec.id===s.id?' selected':''}`} onClick={() => { setSelectedId(s.id); setOtpInput(''); }}>
                  <span className="row1"><strong className="hash-mono">{s.id}</strong><span className={`status ${s.status}`}>{t(`status.${s.status}`)}</span></span>
                  <span className="small muted" style={{display:'block',marginTop:7}}>{D.visibleTestLabel(s, state.role)} · {s.phc}<br/>{s.patCode} · {t('dash.specimens.collected', { date: fmt(s.collectedAt) })}{s.excursion ? ` · ⚠ ${t('dash.specimens.excursionFlag')}` : ''}</span>
                </button>
              ))}
              {!listSpecimens.length && <p className="muted">{isLabRole ? t('dash.specimens.noneInQueue') : t('dash.specimens.none')}</p>}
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
              <h3 style={{margin:0}}>{t('dash.ledger.title')}</h3>
              <span className="small muted">{t('dash.ledger.eventsPending', { count: state.ledger.length, pending })}</span>
              <span style={{marginLeft:'auto',display:'flex',gap:8,flexWrap:'wrap'}}>
                <button className="btn btn-outline btn-sm" onClick={() => setChainReport(D.verifyChain(state.ledger))}>{t('dash.ledger.verifyChain')}</button>
                <button className="btn btn-outline btn-sm" onClick={() => act(() => S.reconcile())}>{t('dash.ledger.reconcile')}</button>
                <button className="btn btn-outline btn-sm" onClick={() => act(() => S.duplicatePacket())}>{t('dash.ledger.simulateDuplicate')}</button>
                <button className="btn btn-outline btn-sm" onClick={() => act(() => S.tamper())}>{t('dash.ledger.simulateTamper')}</button>
              </span>
            </div>
            {chainReport && <div className={`msg ${chainReport.ok?'ok':'err'}`}>{chainReport.ok ? t('dash.ledger.chainOk', { count: chainReport.count }) : t('dash.ledger.chainBroken', { seq: chainReport.atSeq, reason: chainReport.reason })}</div>}
            <div style={{overflowX:'auto'}}>
            <table className="ledger"><thead><tr><th>{t('dash.ledger.seq')}</th><th>{t('dash.ledger.time')}</th><th>{t('dash.ledger.specimen')}</th><th>{t('dash.ledger.event')}</th><th>{t('dash.ledger.actorRole')}</th><th>{t('dash.ledger.payload')}</th><th>{t('dash.ledger.hashPrev')}</th><th>{t('dash.ledger.sync')}</th></tr></thead>
              <tbody>{[...state.ledger].reverse().map(ev => (
                <tr key={ev.seq} style={!chain.ok && ev.seq===chain.atSeq ? {background:'#fdecec'} : undefined}>
                  <td>{ev.seq}</td><td style={{whiteSpace:'nowrap'}}>{fmt(ev.ts)}</td><td className="hash-mono">{ev.specimenId}</td>
                  <td><strong>{t(`event.${ev.type}`, null, ev.type)}</strong></td><td>{ev.actor}<br/><span className="muted small">{t(`demoRole.${ev.role}`, null, D.ROLES[ev.role]?.label)}</span></td>
                  <td style={{minWidth:200}}>{redactPayloadForRole(ev.payload, state.role, t)}</td>
                  <td className="hash-mono">{shortHash(ev.hash,10)}<br/><span className="muted">← {shortHash(ev.prevHash,10)}</span></td>
                  <td><span className={`sync-badge ${ev.sync}`}>{ev.sync}</span></td>
                </tr>))}
              </tbody></table></div>
            <p className="small muted">{t('dash.ledger.reconcileRule')} <em>{t('dash.ledger.reconcile')}</em>. {D.clockSkewReport(state.ledger).length > 0 && <span>{t('dash.ledger.clockSkew', { seqs: D.clockSkewReport(state.ledger).map(x=>x.seq).join(', ') })} </span>}</p>
            <p className="small muted">{t('dash.ledger.tamperRule')}{demoMode ? ` ${t('dash.ledger.tamperDemoReset')}` : ''}</p>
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
              <h3>{t('dash.verify.title')}</h3>
              <p className="small">{t('dash.verify.sub')} <strong>{t('common.only')}</strong> {t('dash.verify.sub2')} <span className="hash-mono">BC-00408 / PAT-2214</span> ({t('dash.verify.authorisedWord')}), <span className="hash-mono">BC-00409 / PAT-1987</span> ({t('dash.verify.inTransitWord')}), <span className="hash-mono">BC-00411 / PAT-1755</span> ({t('dash.verify.excursionWord')}).</p>
              <label className="field"><span>{t('dash.verify.barcode')}</span><input value={pv.id} onChange={e=>setPv({...pv,id:e.target.value})} required/></label>
              <label className="field"><span>{t('dash.verify.code')}</span><input value={pv.code} onChange={e=>setPv({...pv,code:e.target.value})} required/></label>
              <button className="btn btn-teal" type="submit">{t('dash.verify.submit')}</button>
            </form>
            <div className="panel">
              <h3>{t('dash.verify.resultTitle')}</h3>
              {!pvOut && <p className="muted">{t('dash.verify.enterHint')}</p>}
              {pvOut && !pvOut.found && <div className="msg err">{pvOut.reason}</div>}
              {pvOut && pvOut.found && !pvOut.authorised && <div className="msg info">
                <strong>{t('landing.track.noReportExists')}</strong> {pvOut.reason}<br/>
                <span className="small">{t('dash.verify.ghostNote')}</span>
                {pvRecollection && <div data-testid="recollection-status" style={{marginTop:8}}>
                  <strong>{t('auth.patient.activeRecollection')}</strong> {t('auth.patient.newTube')} <span className="hash-mono">{pvRecollection.id}</span> · {t(`status.${pvRecollection.status}`, null, pvRecollection.status.replace(/_/g,' '))} · {t('dash.verify.linkedTo', { id: pvOut.specimen.id })}. {t('dash.verify.recollectionNote')}
                </div>}
              </div>}
              {pvOut && pvOut.authorised && <div>
                <div className="msg ok">✓ {t('landing.track.authorisedFor', { id: pvOut.specimen.id })}.</div>
                <p><strong>{pvOut.specimen.testType}</strong> · {pvOut.specimen.phc}</p>
                <p style={{fontSize:17}}>{pvOut.report?.result_text ?? pvOut.specimen.result}</p>
                <p className="small muted">{t('landing.track.authorisedBy', { by: pvOut.specimen.authorisedBy || pvOut.report?.authorised_by })} · {pvOut.specimen.authorisedAt ? fmt(pvOut.specimen.authorisedAt) : fmt(pvOut.report?.authorised_at)}<br/>{t('dash.verify.resultLockHash')}: <span className="hash-mono">{pvOut.report?.result_hash || pvOut.specimen.resultHash}</span></p>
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
  const { t } = useI18n();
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
      setSrvMsg(S.auth?.token ? t('dash.oversight.apiUnreachable') : t('dash.oversight.signInForAlerts'));
    }
  };
  useEffect(() => { if (showOps) loadSrv(); }, [S.auth?.token, showOps]);
  const runSweep = async () => {
    const h = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
    try {
      const r = await fetch(apiUrl('/api/worker/sweep'), { method: 'POST', headers: h });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setSrvMsg(t('dash.oversight.sweepDone', { alerts: b.alertsCreated, notifs: b.notificationsQueued }));
    } catch (e) { setSrvMsg(t('dash.oversight.sweepUnavailable', { error: e.message })); }
    loadSrv();
  };
  return (
    <div>
      <div className="stats" style={{gridTemplateColumns:'repeat(5,1fr)'}}>
        <div className="stat"><div className="n">{m.slaPct === null ? '—' : m.slaPct + '%'}</div><div className="l">{t('dash.oversight.slaStat', { hours: D.SLA_HOURS })}</div></div>
        <div className="stat"><div className="n">{m.avgTransitH === null ? '—' : m.avgTransitH.toFixed(1) + 'h'}</div><div className="l">{t('dash.oversight.avgTransit')}</div></div>
        <div className="stat"><div className="n">{m.rejectionRate}%</div><div className="l">{t('dash.oversight.rejectionRate')}</div></div>
        <div className="stat"><div className="n">{m.excursionRate}%</div><div className="l">{t('dash.oversight.excursionRate')}</div></div>
        <div className="stat"><div className="n">{m.stuck.length + exceptions.length}</div><div className="l">{t('dash.oversight.openExceptions')}</div></div>
      </div>
      <div className="grid2">
        <div className="panel">
          <h3>{t('dash.oversight.exceptionQueue')}</h3>
          <p className="small">{t('dash.oversight.exceptionSub')} <strong>{t('roles.SUPERVISOR_MO')}</strong>, {t('dash.oversight.openSpecimenTo')} <strong>{t('dash.oversight.recollection')}</strong> {t('common.or')} <strong>{t('dash.oversight.reassignment')}</strong>.</p>
          {!exceptions.length && <p className="muted">{t('dash.oversight.noExceptions')}</p>}
          {exceptions.map(s => (
            <button key={s.id} className="spec-item" onClick={() => selectSpecimen(s.id)}>
              <span className="row1"><strong className="hash-mono">{s.id}</strong><span className={`status ${s.status}`}>{t(`status.${s.status}`)}</span></span>
              <span className="small muted" style={{display:'block',marginTop:6}}>
                {D.visibleTestLabel(s, S.state.role)} · {[s.excursion && `⚠ ${t('dash.specimens.excursionFlag')}`, s.qc?.result==='REJECT' && t('dash.oversight.qcRejectedReason', { reason: s.qc.reason }), s.delays?.length && t('dash.oversight.delayReportsCount', { count: s.delays.length }), D.isStuck(s) && t('dash.oversight.stuck', { detail: D.isStuck(s) })].filter(Boolean).join(' · ')}
              </span>
            </button>
          ))}
        </div>
        <div className="panel">
          <h3>{t('dash.oversight.adminMetrics')}</h3>
          <p className="small">{t('dash.oversight.adminMetricsSub')}</p>
          <h4 style={{margin:'12px 0 6px'}}>{t('dash.oversight.rejectionsByReason')}</h4>
          {Object.keys(m.byReason).length ? Object.entries(m.byReason).map(([r,n]) => <p key={r} className="small" style={{margin:'3px 0'}}>{r}: <strong>{n}</strong></p>) : <p className="small muted">{t('dash.oversight.noRejectionsYet')}</p>}
          <h4 style={{margin:'14px 0 6px'}}>{t('dash.oversight.byFacility')}</h4>
          <table className="ledger"><thead><tr><th>{t('dash.oversight.phcCol')}</th><th>{t('dash.oversight.totalCol')}</th><th>{t('dash.oversight.rejectedCol')}</th><th>{t('dash.oversight.excursionsCol')}</th></tr></thead>
            <tbody>{Object.entries(m.byPhc).map(([phc,v]) => <tr key={phc}><td>{phc}</td><td>{v.total}</td><td>{v.rejected}</td><td>{v.excursion}</td></tr>)}</tbody></table>
          <p className="small muted" style={{marginTop:12}}>{t('dash.oversight.clockSkewLine', { seqs: m.clockSkew.length ? m.clockSkew.map(x => `seq ${x.seq}`).join(', ') : t('common.none') })}</p>
        </div>
      </div>
      {isDistrictAdmin && <FacilityApprovalQueue S={S} />}
      {canProvision && <StaffProvisioning S={S} />}
      {isDistrictAdmin && <DeviceRevocation S={S} act={act} />}
      {showOps && (
        <div className="panel" style={{marginTop:20}} data-testid="server-alerts-feed">
          <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
            <h3 style={{margin:0}}>{t('dash.oversight.serverAlerts')}</h3>
            <span className="small muted" style={{fontWeight:700}}>{t('dash.oversight.opsDiagnostics')}</span>
            <button className="btn btn-teal btn-sm" data-testid="sweep-btn" style={{marginLeft:'auto'}} onClick={runSweep}>{t('dash.oversight.runSweep')}</button>
            <button className="btn btn-outline btn-sm" onClick={loadSrv}>{t('common.refresh')}</button>
          </div>
          {srvMsg && <div className="msg info">{srvMsg}</div>}
          {srvAlerts ? <>
            <h4 style={{margin:'14px 0 6px'}}>{t('dash.oversight.exceptionAlerts')}</h4>
            {!srvAlerts.length && <p className="small muted">{t('dash.oversight.noServerAlerts')}</p>}
            {srvAlerts.slice(0, 8).map(a => (
              <p key={a.alert_id} className="small" style={{margin:'4px 0'}}><span className={`status ${a.severity === 'CRITICAL' ? 'REJECTED' : a.severity === 'HIGH' ? 'QUARANTINED' : 'RECEIVED'}`}>{a.alert_type}</span>{' '}
                <strong className="hash-mono">{a.specimen_id}</strong> · {a.status} · {a.message}</p>
            ))}
            <h4 style={{margin:'14px 0 6px'}}>{t('dash.oversight.outbox')}</h4>
            {!srvNotifs?.length && <p className="small muted">{t('dash.oversight.outboxEmpty')}</p>}
            {srvNotifs?.slice(0, 8).map(n => (
              <p key={n.notif_id} className="small" style={{margin:'4px 0'}}><span className="status">{n.channel}</span>{' '}
                → <strong>{n.recipient_role}</strong> ({n.recipient_target}) · {n.status} · {n.body}</p>
            ))}
          </> : <p className="small muted">{t('dash.oversight.liveFeedHint')}</p>}
        </div>
      )}
    </div>
  );
}

function ProfileModal({ S, open, onClose }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  if (!open) return null;
  const user = S.auth?.user || {};
  const role = user.role || SERVER_ROLE[S.state.role] || 'PHC_STAFF';
  const demoKey = Object.keys(SERVER_ROLE).find(k => SERVER_ROLE[k] === role);
  const demoAcct = demoKey ? DEMO_LOGIN[demoKey] : null;
  const fallback = demoAcct && (S.auth?.offline || (user.email && user.email === demoAcct.email)) ? demoAcct : null;
  const staffName = user.name || D.ROLES[S.state.role]?.actor || user.email || t('dash.profile.staffFallback');
  const facilityCode = user.facility_code || fallback?.facility_code || t('dash.profile.notAssigned');
  const phone = user.phone || fallback?.phone || '—';
  const facility = user.facility_id || fallback?.facility_id || D.ROLES[S.state.role]?.home || '—';
  const district = user.district_id || '—';
  const deviceId = S.auth?.deviceId || 'local';
  const sessionMode = S.auth?.offline || !S.auth?.token ? t('auth.api.offlineCached') : t('dash.profile.serverVerified');
  const actorToken = user.actor_token || '';
  const hprId = user.hpr_id || '';
  const languagesKnown = user.languages_known || '';
  const deviceChannel = user.device_channel || '';
  const allowedSignatureType = user.allowed_signature_type || '';
  const isPathologist = String(user.role || '').toUpperCase() === 'PATHOLOGIST';
  const isLabTeam = ['LAB_TECH', 'PATHOLOGIST'].includes(String(user.role || '').toUpperCase());
  const copyCode = async () => {
    if (!facilityCode || facilityCode === t('dash.profile.notAssigned')) return;
    try { await navigator.clipboard.writeText(facilityCode); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setCopied(false); }
  };
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={t('dash.profile.aria')}
      data-testid="profile-modal" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card profile-card">
        <div className="profile-head">
          <div>
            <span className="pill">{t('dash.profile.pill')}</span>
            <h3>{staffName}</h3>
            <p className="small muted">{user.email || '—'} · {phone}</p>
          </div>
          <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
            <LangSwitcher />
            <button className="btn btn-outline btn-sm" type="button" onClick={onClose} data-testid="profile-close">{t('common.close')}</button>
          </div>
        </div>
        <div className="profile-grid">
          <div className="profile-item"><span>{t('dash.profile.roleTier')}</span><strong data-testid="profile-role">{t(`roles.${role}`, null, role)}{PROFILE_TIER[role] ? ` · ${t(`tier.${PROFILE_TIER[role]}`)}` : ''}</strong></div>
          <div className="profile-item"><span>{t('dash.profile.facility')}</span><strong data-testid="profile-facility">{facility}</strong></div>
          <div className="profile-item"><span>{t('auth.register.districtBlock')}</span><strong>{district}</strong></div>
          <div className="profile-item"><span>{t('dash.profile.sessionMode')}</span><strong data-testid="profile-session">{sessionMode}</strong></div>
          <div className="profile-item"><span>{t('dash.profile.boundDevice')}</span><strong className="hash-mono" data-testid="profile-device">{deviceId}</strong></div>
          {actorToken && <div className="profile-item"><span>{t('dash.profile.actorToken')}</span><strong className="hash-mono" data-testid="profile-actor-token">{actorToken}</strong></div>}
          {hprId && <div className="profile-item"><span>HPR ID</span><strong data-testid="profile-hpr-id">{hprId}</strong></div>}
          {languagesKnown && <div className="profile-item"><span>{t('dash.profile.languagesKnown')}</span><strong data-testid="profile-languages">{languagesKnown}</strong></div>}
          {deviceChannel && <div className="profile-item"><span>{t('dash.profile.deviceChannel')}</span><strong data-testid="profile-device-channel">{deviceChannel}</strong></div>}
          {allowedSignatureType && <div className="profile-item"><span>{t('dash.profile.allowedSignature')}</span><strong data-testid="profile-signature-type">{allowedSignatureType}</strong></div>}
          {isPathologist && <div className="profile-item"><span>{t('dash.profile.pathologist2fa')}</span><strong data-testid="profile-2fa">{user.totp_enrolled ? t('dash.profile.enrolled') : t('dash.profile.notEnrolled')}</strong></div>}
          <div className="profile-item profile-code">
            <span>{t('auth.facilityCode')}</span>
            <strong className="hash-mono" data-testid="profile-facility-code">{facilityCode}</strong>
            <button className="btn btn-outline btn-sm" type="button" data-testid="profile-copy-code" onClick={copyCode} disabled={facilityCode === t('dash.profile.notAssigned')}>
              {copied ? t('common.copied') : t('common.copy')}
            </button>
          </div>
        </div>
        <p className="small muted" style={{marginTop:12}}>{t('dash.profile.shareCodeNote')}</p>
        {isLabTeam && <p className="small muted" style={{marginTop:8}} data-testid="lab-team-note">{t('dash.profile.labTeamNote')}</p>}
      </div>
    </div>
  );
}

function FacilityApprovalQueue({ S }) {
  const { t } = useI18n();
  const [requests, setRequests] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const headers = S.auth?.token ? { Authorization: `Bearer ${S.auth.token}` } : {};
  const load = async () => {
    if (!S.auth?.token) { setRequests(null); setMsg(t('dash.approvals.signInHint')); return; }
    try {
      const r = await fetch(apiUrl('/api/admin/facility-requests'), { headers });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setRequests(b?.requests || []);
      setMsg('');
    } catch (e) {
      setRequests(null);
      setMsg(t('dash.approvals.unavailable', { error: e.message }));
    }
  };
  useEffect(() => { load(); }, [S.auth?.token]);
  const review = async (requestId, action) => {
    setBusy(`${requestId}:${action}`);
    try {
      const r = await fetch(apiUrl(`/api/admin/facility-requests/${encodeURIComponent(requestId)}/${action}`), { method: 'POST', headers });
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error || `HTTP ${r.status}`);
      setMsg(action === 'approve' ? t('dash.approvals.approved', { id: requestId }) : t('dash.approvals.rejected', { id: requestId }));
      await load();
    } catch (e) {
      setMsg(action === 'approve' ? t('dash.approvals.approveFailed', { error: e.message }) : t('dash.approvals.rejectFailed', { error: e.message }));
    } finally { setBusy(''); }
  };
  const pending = (requests || []).filter(r => r.status === 'PENDING_APPROVAL');
  return (
    <div className="panel" style={{marginTop:20}} data-testid="facility-approvals">
      <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
        <h3 style={{margin:0}}>{t('dash.approvals.title')}</h3>
        <span className="small muted">{t('dash.approvals.sub')}</span>
        <button className="btn btn-outline btn-sm" style={{marginLeft:'auto'}} onClick={load} data-testid="facility-requests-refresh">{t('common.refresh')}</button>
      </div>
      {msg && <div className={`msg ${/failed|unavailable/i.test(msg) ? 'err' : 'info'}`} data-testid="facility-approvals-msg">{msg}</div>}
      {requests === null ? (
        <p className="small muted">{t('dash.approvals.noLiveQueue')}</p>
      ) : !pending.length ? (
        <p className="small muted" data-testid="facility-requests-empty">{t('dash.approvals.nonePending')}</p>
      ) : (
        <div className="facility-request-list">
          {pending.map(r => (
            <div key={r.request_id} className="facility-request" data-testid={`facility-request-${r.request_id}`}>
              <div className="facility-request-main">
                <div className="row1">
                  <strong>{r.facility_name}</strong>
                  <span className="status PENDING">{r.facility_type}</span>
                </div>
                <div className="small muted">{r.request_id} · {r.facility_code} · {r.district_block} · {t('dash.approvals.head')} {r.head_name} · {r.phone}</div>
                {facilityRegistrationNote(r.facility_name) && <span className="facility-status-note" data-testid={`facility-status-${r.request_id}`}>⚠ {t(facilityRegistrationNote(r.facility_name).key, facilityRegistrationNote(r.facility_name).vars)}</span>}
              </div>
              <div className="facility-request-actions">
                <button className="btn btn-teal btn-sm" disabled={busy === `${r.request_id}:approve`}
                  onClick={() => review(r.request_id, 'approve')} data-testid={`approve-${r.request_id}`}>{t('dash.approvals.approve')}</button>
                <button className="btn btn-outline btn-sm" disabled={busy === `${r.request_id}:reject`}
                  onClick={() => review(r.request_id, 'reject')} data-testid={`reject-${r.request_id}`}>{t('dash.approvals.reject')}</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function StaffProvisioning({ S }) {
  const { t } = useI18n();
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
        <h3 style={{ margin: 0 }}>{t('dash.provision.title')}</h3>
        <span className="small muted">{t('dash.provision.sub')}</span>
      </div>
      <p className="small">{t('dash.provision.intro')} <strong>{t('dash.provision.smsOnlyCourier')}</strong> {t('dash.provision.intro2')} <span className="hash-mono">HANDOFF</span> / <span className="hash-mono">DELAY</span> {t('dash.provision.on2gPhone')}</p>
      <form onSubmit={submit} className="inline-form" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label className="field"><span>{t('auth.field.fullName')}</span><input data-testid="provision-name" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="e.g. Suresh Kumar" required /></label>
        <label className="field"><span>{t('dash.provision.mobileNumber')}</span><input data-testid="provision-phone" inputMode="tel" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} placeholder="+91…" required /></label>
        <label className="field"><span>{t('auth.invite.role')}</span>
          <select data-testid="provision-role" value={form.role} onChange={e => setForm({ ...form, role: e.target.value, sms_only: e.target.value === 'COURIER' })}>
            <option value="COURIER">{t('roles.COURIER')}</option>
            <option value="PHC_STAFF">{t('roles.PHC_STAFF')}</option>
            <option value="LAB_TECH">{t('roles.LAB_TECH')}</option>
          </select></label>
        <label className="field"><span>{t('dash.provision.facility')}</span>
          <select data-testid="provision-facility" value={form.facility_id} onChange={e => setForm({ ...form, facility_id: e.target.value })}>
            {facilityOptions.map(f => <option key={f}>{f}</option>)}
          </select></label>
        {isCourier && (
          <label className="checkrow" style={{ paddingBottom: 8 }}><input data-testid="provision-sms-only" type="checkbox" checked={form.sms_only} onChange={e => setForm({ ...form, sms_only: e.target.checked })} />
            <span>{t('dash.provision.smsOnly')}</span></label>
        )}
        <button className="btn btn-teal" type="submit" data-testid="provision-submit" disabled={busy}>{busy ? t('dash.provision.busy') : isCourier && form.sms_only ? t('dash.provision.registerSmsCourier') : t('dash.provision.createInvite')}</button>
      </form>
      {error && <div className="msg err" data-testid="provision-error">{error}</div>}
      {result && (
        <div className="msg ok" data-testid="provision-result">
          {result.sms_only || (isCourier && form.sms_only)
            ? <>✓ {t('dash.provision.smsCourierRegistered')} <strong>{result.user?.name || form.name}</strong> {t('dash.provision.registeredOn')} <strong>{result.user?.phone || form.phone}</strong>. {t('dash.provision.canTextNow')}</>
            : <>✓ {t('dash.provision.inviteCreatedFor')} <strong>{result.name}</strong> ({result.role}). {t('dash.provision.codeLabel')}: <strong className="hash-mono" data-testid="provision-code">{result.code}</strong> — {t('dash.provision.singleUse48h')}</>}
        </div>
      )}
    </div>
  );
}

function DeviceRevocation({ S, act }) {
  const { t } = useI18n();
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
      setMsg(b.revoked ? t('dash.revoke.deviceRevoked', { id: deviceId.trim(), count: b.revoked }) : t('dash.revoke.noActiveMatch', { id: deviceId.trim() }));
    } catch (err) { setMsg(t('dash.revoke.failed', { error: err.message })); }
    finally { setBusy(''); }
  };
  const reassign = (id) => {
    if (!newCourier.trim()) { setMsg(t('dash.revoke.enterCourierFirst')); return; }
    try {
      act(() => S.reassign(id, { toCourier: newCourier.trim() }));
      setMsg(t('dash.revoke.reassigned', { id, courier: newCourier.trim() }));
    } catch (err) { setMsg(t('dash.revoke.reassignFailed', { error: err.message })); }
  };
  return (
    <div className="panel" style={{ marginTop: 20 }} data-testid="device-revocation">
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0 }}>{t('dash.revoke.title')}</h3>
        <span className="small muted">{t('dash.revoke.sub')}</span>
      </div>
      <p className="small">{t('dash.revoke.intro')}</p>
      <form className="inline-form" onSubmit={revoke} style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label className="field"><span>{t('dash.revoke.deviceId')}</span><input data-testid="revoke-device-id" value={deviceId} onChange={e => setDeviceId(e.target.value)} placeholder="dev-…" required /></label>
        <button className="btn btn-red" type="submit" data-testid="revoke-device-btn" disabled={busy === 'revoke'}>{busy === 'revoke' ? t('dash.revoke.busy') : t('dash.revoke.submit')}</button>
      </form>
      {msg && <div className={`msg ${/failed|no active/i.test(msg) ? 'err' : 'info'}`} data-testid="revoke-msg">{msg}</div>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12, alignItems: 'flex-end' }}>
        <label className="field" style={{ margin: 0 }}><span>{t('dash.revoke.filterCourier')}</span><input value={courierName} onChange={e => setCourierName(e.target.value)} placeholder="e.g. Ravi" /></label>
        <label className="field" style={{ margin: 0 }}><span>{t('dash.revoke.replacementCourier')}</span><input data-testid="reassign-courier" value={newCourier} onChange={e => setNewCourier(e.target.value)} placeholder="e.g. Suresh (rider 2)" /></label>
      </div>
      {!held.length ? <p className="small muted" style={{ marginTop: 10 }}>{t('dash.revoke.noInTransit')}</p> : (
        <div className="facility-request-list" style={{ marginTop: 10 }}>
          {held.map(s => (
            <div key={s.id} className="facility-request">
              <div className="facility-request-main">
                <div className="row1"><strong className="hash-mono">{s.id}</strong><span className="status WITH_COURIER">{t('status.WITH_COURIER')}</span></div>
                <div className="small muted">{D.visibleTestLabel(s, S.state.role)} · {t('dash.revoke.currently', { courier: s.courier || t('dash.revoke.unassigned') })} · → {s.assignedLab}</div>
              </div>
              <div className="facility-request-actions">
                <button className="btn btn-outline btn-sm" data-testid={`reassign-${s.id}`} onClick={() => reassign(s.id)}>{t('dash.revoke.reassign')}</button>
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
  const { t } = useI18n();
  const fmt = useDateFmt();
  const [diagTodo, setDiagTodo] = useState('');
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
  const secondIdentifier = patientSecondId(cachedPatient, t);
  const safeTestLabel = D.visibleTestLabel(spec, S.state.role);
  const rule = D.lookupTestRule(spec.testType);
  const showResultValue = D.canViewResultValue(S.state.role);
  const resultHiddenText = t('dash.detail.resultHidden');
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
  const tempWithinWindow = tmp => Number.isFinite(tmp) && tmp >= window.minC && tmp <= window.maxC && !(!frozenWindow && window.doNotRefrigerate && tmp <= 8);
  const arrivalPass = arrivalEntered && tempWithinWindow(arrivalTemp);
  const windowLabel = frozenWindow
    ? t('dash.temp.frozen', { min: window.minC, max: window.maxC })
    : window.doNotRefrigerate
      ? t('dash.temp.ambientDoNotRefrigerate', { min: window.minC, max: window.maxC })
      : t('dash.temp.range', { min: window.minC, max: window.maxC });
  const latestTempReading = spec.tempReadings?.length ? spec.tempReadings[spec.tempReadings.length - 1].temp : null;
  const observedTemp = arrivalEntered ? arrivalTemp : latestTempReading;
  const elapsedHours = spec.collectedAt ? Math.max(0, (Date.now() - new Date(spec.collectedAt).getTime()) / 3.6e6) : 0;
  const handling = Number.isFinite(observedTemp)
    ? D.assessSpecimenHandling(spec, observedTemp, elapsedHours)
    : { ok: true, flags: [] };
  const scaleMin = Math.min(0, window.minC - 2);
  const scaleMax = Math.max(14, window.maxC + 2);
  const tempPct = tmp => Math.min(100, Math.max(0, ((tmp - scaleMin) / (scaleMax - scaleMin)) * 100));
  const safeLeft = tempPct(window.minC), safeWidth = Math.max(0, tempPct(window.maxC) - safeLeft);
  const selectedRejection = D.lookupRejectionReason(qcReason) || D.REJECTION_REASONS[0];
  const issues = [];
  if (spec.excursion) issues.push(t('dash.detail.issueExcursion'));
  if (!spec.preSealConfirmed) issues.push(t('dash.detail.issuePreSeal'));
  const otpSession = S.otpSession && S.otpSession.specimenId === spec.id ? S.otpSession : null;
  return (
    <div className="panel">
      <div style={{display:'flex',gap:14,flexWrap:'wrap',alignItems:'flex-start'}}>
        <div>
          <h3 style={{marginBottom:2}} className="hash-mono">{spec.id}</h3>
          <div className="small muted">{safeTestLabel} · {spec.phc} · {t('dash.detail.patient')} {spec.patCode} · <span data-testid="clsi-second-id">{t('dash.detail.secondId')}: {secondIdentifier}</span><br/>{t('dash.detail.collectedBy', { date: fmt(spec.collectedAt), by: spec.collector })}{spec.volumeMl ? ` · ${spec.volumeMl}mL` : ` · ${t('dash.detail.volumePending')}`} · → {spec.assignedLab}{spec.recollectionOf ? ` · ${t('dash.detail.recollectionOf', { id: spec.recollectionOf })}` : ''}{D.isStuck(spec) ? ` · ⚠ ${t('dash.oversight.stuck', { detail: D.isStuck(spec) })}` : ''}</div>
        </div>
        <span style={{marginLeft:'auto',display:'flex',gap:8,alignItems:'center'}}><button className="btn btn-outline btn-sm" data-testid="print-label-btn" onClick={() => onPrint && onPrint()}>🖨 {t('dash.detail.printLabel')}</button><span className={`status ${spec.status}`} style={{fontSize:13,padding:'7px 14px'}}>{t(`status.${spec.status}`)}</span></span>
      </div>

      <details className="custody-pass-drawer" open={demoMode}>
        <summary className="small muted">Show Tube Barcode &amp; Custody QR</summary>
      <div className="custody-pass">
        <div className="custody-pass-head">
          <span>{t('dash.detail.custodyPass')}</span>
          <span className="small muted">{t('dash.detail.nextHandoff', { stage: nextHandoffStage(spec) })}</span>
        </div>
        <div className="custody-pass-grid">
          <div className="custody-qr">
            <RealQR payload={qrFor(spec, allEvents, S.auth?.routeKeyHex || null)} size={220} label={t('dash.detail.handoffQr', { id: spec.id })}/>
            <span className="small muted">{t('dash.detail.signedHandoffQr')}</span>
          </div>
          <div className="custody-barcode">
            <RealBarcode text={spec.id} height={52}/>
            <div className="hash-mono" style={{fontWeight:800,marginTop:6}}>{spec.id} · {spec.patCode} · {safeTestLabel}</div>
            <button className="btn btn-outline btn-sm" data-testid="copy-payload-btn" style={{marginTop:10}}
              onClick={async () => { try { await navigator.clipboard.writeText(qrFor(spec, allEvents, S.auth?.routeKeyHex || null)); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied('failed'); setTimeout(() => setCopied(false), 2000); } }}>
              {copied === true ? t('common.payloadCopied') : copied === 'failed' ? t('dash.detail.copyFailed') : `⧉ ${t('common.copyPayload')}`}
            </button>
          </div>
        </div>
        <details className="payload-details">
          <summary>{t('dash.detail.inspectPayload')}</summary>
          <div className="hash-mono payload-json">{qrFor(spec, allEvents, S.auth?.routeKeyHex || null)}</div>
          <div className="small muted" style={{marginTop:6}}>{t('dash.detail.payloadNote')}</div>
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

      {checklistApplies(spec) && canUseDiagnosticChecklist(S.state.role) && (
        <DiagnosticTodoCard spec={spec} S={S} t={t} newTodo={diagTodo} setNewTodo={setDiagTodo} />
      )}

      {issues.map((txt,i) => <div key={i} className="msg err" style={{marginTop:12}}>{txt}</div>)}

      <h4 style={{margin:'18px 0 4px'}}><IconThermo size={18}/> {t('dash.detail.tempReadings', { window: windowLabel })}</h4>
      <div className="range-wrap">
        <div className={`range-track dynamic${spec.excursion ? ' excursion' : ''}`} role="img"
          aria-label={t('dash.detail.tempAria', { readings: spec.tempReadings.map(r => r.temp + '°C').join(', '), min: window.minC, max: window.maxC })}>
          <span className="range-safe-band" style={{ left: `${safeLeft}%`, width: `${safeWidth}%` }} />
          {spec.tempReadings.map((r,i) => {
            const pct = tempPct(r.temp);
            const bad = !tempWithinWindow(r.temp);
            const isNow = i === spec.tempReadings.length - 1;
            return <span key={i} className={`range-marker${bad ? ' bad' : ''}${isNow ? ' now' : ''}`}
              style={{ left: `${pct}%` }} title={`${r.temp}°C — ${r.note}${bad ? ` (${t('dash.temp.excursionWord')})` : ''}${isNow ? ` · ${t('dash.temp.latestWord')}` : ''}`} />;
          })}
        </div>
        <div className="range-labels"><span>{scaleMin}°C</span><span className="safe">{window.minC}°C {t('dash.temp.safeWord')}</span><span className="safe">{window.maxC}°C {t('dash.temp.safeWord')}</span><span>{scaleMax}°C</span></div>
      </div>
      <div className="small muted">{spec.tempReadings.length ? t('dash.detail.latestTemp', { temp: spec.tempReadings[spec.tempReadings.length-1].temp }) + ' · ' : ''}{spec.tempReadings.map(r => `${r.temp}°C`).join(' · ')} — {t('dash.detail.readingsCount', { count: spec.tempReadings.length })}{spec.excursion ? ` · ⚠ ${t('dash.detail.excursionCrimson')}` : ` · ${t('dash.detail.allWithin', { window: windowLabel })}`}</div>

      {!handling.ok && (
        <div className="action-box handling-flag-card" data-testid="handling-flag-card">
          <h4>⚠ {t('dash.detail.handlingFlagTitle')}</h4>
          <p className="small" style={{marginTop:0}}>{t('dash.detail.handlingFlagShort')}</p>
          {handling.flags.map((f, i) => (
            <p key={`${f.code}-${i}`} className="small" style={{margin:'4px 0'}}>
              <strong>{f.code}</strong> · {f.message}<br/>
              <span className="muted">{t('dash.detail.requiredLabAction')}: {f.labAction}</span>
            </p>
          ))}
        </div>
      )}

      {/* ---- contextual actions ---- */}
      {!spec.preSealConfirmed && spec.status==='COLLECTED' && role === 'collector' && (
        <div className="action-box"><h4>{t('dash.detail.confirmPreSealTitle')}</h4>
          <p>{t('dash.detail.confirmPreSealBody', { min: D.MIN_VOLUME_ML[spec.testType] })}</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.confirmPreSeal(spec.id, preSealVol));}}>
            <label className="field"><span>{t('dash.detail.volumeMl')}</span><input type="number" step="0.5" value={preSealVol} onChange={e=>setPreSealVol(e.target.value)} required/></label>
            <button className="btn btn-teal" type="submit">{t('dash.detail.confirmSeal')}</button>
          </form></div>
      )}
      {spec.handoffStage===0 && spec.preSealConfirmed && (
        (spec.status==='COLLECTED' && role==='collector') ||
        (spec.status==='WITH_COURIER' && role==='courier')
      ) && (
        <div className="action-box"><h4>{t('dash.detail.handoffTo', { who: spec.status==='COLLECTED' ? t('roles.COURIER').toLowerCase() : t('dash.detail.lab').toLowerCase() })} (TOTP)</h4>
          <p>{t('dash.detail.handoffBody')}</p>
          <button className="btn btn-teal btn-sm" onClick={() => act(() => S.issueOtp(spec.id))}>{t('dash.detail.issueOtp')}</button></div>
      )}
      {otpSession && spec.pendingOtpHash && (demoMode || (spec.handoffStage===1 && role==='collector') || (spec.handoffStage===2 && role==='courier')) && (
        <div className="action-box" style={{borderColor:'#7c4a03',background:'#fdf8ec'}}><h4>{t('dash.detail.readOtpToReceiver')}</h4>
          <span className="big-otp">{otpSession.otp}</span>
          <p className="small">{t('dash.detail.stageSwitchNote')} · {spec.handoffStage===1 ? t('dash.detail.stage1') : t('dash.detail.stage2')} · {t('dash.detail.validBriefly')}</p>
          {(demoMode || (role==='courier' && spec.status==='WITH_COURIER')) && (
          <div data-testid="specimen-dispatch-packet-qr" style={{marginTop:10}}>
            <RealQR payload={dispatchQrFor(spec, { ledger: allEvents, signKey: S.auth?.routeKeyHex || null, dispatcher: S.auth?.user?.name || D.ROLES[S.state.role].actor })} size={260} label={t('dash.collected.dispatchQr', { id: spec.id })}/>
            <span className="small muted" style={{display:'block',marginTop:4}}>{t('dash.detail.packetQrNote', { from: spec.phc, to: spec.assignedLab, temp: tempBandFor(spec) })}</span>
          </div>
          )}
        </div>
      )}
      {spec.pendingOtpHash && spec.handoffStage>0 && ((spec.handoffStage===1 && role==='courier') || (spec.handoffStage===2 && role==='labtech')) && (
        <div className="action-box"><h4>{t('dash.detail.acceptHandoff', { stage: spec.handoffStage, route: spec.handoffStage===1 ? t('dash.detail.stage1') : t('dash.detail.stage2') })}</h4>
          <p>{t('dash.detail.enterOtpBody')} {spec.handoffStage===1 ? t('dash.detail.requiresCourier') : t('dash.detail.requiresLabTech')} {t('dash.detail.wrongCodesNote')}</p>
          {scanOk && scanOk.payload?.v === 2 && (
            <div className="packet-verify-card" data-testid="specimen-packet-card" style={{ border: '1px solid #a7f3d0', background: '#f4faf8', borderRadius: 10, padding: '10px 12px', margin: '4px 0 10px' }}>
              <strong>{t('dash.detail.packetCardTitle', { pkg: scanOk.payload.pkg })}</strong> · {t('dash.detail.signatureValid')}
              <div className="small" style={{ marginTop: 6, lineHeight: 1.6 }}>
                <div><strong>{t('dash.detail.packet.dispatcher')}:</strong> {scanOk.payload.dsp} <span className="muted">({scanOk.payload.from})</span></div>
                <div><strong>{t('dash.detail.packet.dispatched')}:</strong> {fmt(scanOk.payload.dt)} · <strong>{t('dash.detail.packet.received')}:</strong> {fmt(scanOk.receivedAt)} · <strong>{t('dash.detail.packet.elapsed')}:</strong> {scanOk.elapsedHours.toFixed(1)} h</div>
                <div><strong>{t('dash.detail.packet.destination')}:</strong> {scanOk.payload.to} · <strong>{t('dash.detail.packet.expectedTubes')}:</strong> {scanOk.payload.ids.join(', ')}</div>
              </div>
            </div>
          )}
          {scanOk && scanOk.payload?.v !== 2 && <div className="msg ok" data-testid="qr-verified-badge" style={{marginTop:0}}>✓ {t('dash.detail.qrVerified', { id: scanOk.payload.id, stage: scanOk.payload.st })}</div>}
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.acceptOtp(spec.id, otpInput, packetMeta)); setOtpInput(''); setScanOk(null);}}>
            <label className="field"><span>{t('dash.detail.otpLabel')}</span><input inputMode="numeric" value={otpInput} onChange={e=>setOtpInput(e.target.value)} placeholder="e.g. 482915" required/></label>
            <button className="btn btn-teal" type="submit">{t('dash.detail.verifyAccept')}</button>
            <button type="button" className="btn btn-outline" data-testid="scan-qr-btn" onClick={() => setScanOpen(true)}>{spec.handoffStage===2 && role==='labtech' ? t('dash.detail.verifyPacketUsb') : `📷 ${t('tools.scan.title')}`}</button>
          </form>
          <ScannerModal open={scanOpen} expectedStage={spec.handoffStage} signKey={S.auth?.routeKeyHex || null}
            myFacility={S.auth?.user?.facility_id} myRole={S.auth?.user?.role || S.state.role} expectedSpecimenId={spec.id}
            onClose={() => setScanOpen(false)}
            onVerified={(text, a) => { if (a.payload?.v !== 2 && a.payload.id !== spec.id && onSelectSpecimen) onSelectSpecimen(a.payload.id); setScanOk(a); }} /></div>
      )}
      {spec.status==='WITH_COURIER' && role==='labtech' && !(spec.pendingOtpHash && spec.handoffStage===2) && (
        <div className="action-box" data-testid="lab-receive-box">
          <h4>{t('dash.detail.labReceiveTitle')}</h4>
          <div data-testid="lab-receipt-qr" style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 10 }}>
            <RealQR payload={dispatchQrPayloadFor({
              ids: [spec.id], stage: 2, dispatcher: S.auth?.user?.name || 'Lab',
              fromFacility: spec.phc, toLab: spec.assignedLab,
              dispatchTs: spec.dispatchedAt || spec.collectedAt,
              tempBand: tempBandFor(spec),
              prevHash: allEvents.length ? allEvents[allEvents.length - 1].hash : '',
              signKey: S.auth?.routeKeyHex || null,
            })} size={280} label={t('dash.detail.labReceiptQrLabel', { id: spec.id })} />
            <div className="small" style={{ minWidth: 170, flex: 1 }}>
              <strong>{t('dash.detail.labReceiptQrTitle')}</strong>
              <div><strong>{t('dash.detail.packet.tube')}:</strong> <span className="hash-mono">{spec.id}</span></div>
              <div><strong>{t('dash.detail.packet.from')}:</strong> {spec.phc}</div>
              <div><strong>{t('dash.detail.packet.to')}:</strong> {spec.assignedLab}</div>
              <div><strong>{t('dash.detail.packet.handling')}:</strong> {tempBandFor(spec)}</div>
            </div>
          </div>
          <p>{t('dash.detail.labReceiptBody')}</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.acceptOtp(spec.id, otpInput)); setOtpInput(''); setScanOk(null);}}>
            <label className="field"><span>{t('dash.detail.courierOtp')}</span><input inputMode="numeric" value={otpInput} onChange={e=>setOtpInput(e.target.value)} placeholder={t('dash.detail.otpPlaceholder')} required /></label>
            <button className="btn btn-teal" type="submit">{t('dash.detail.receiveAtLab')}</button>
            <button type="button" className="btn btn-outline" data-testid="scan-qr-btn" onClick={() => setScanOpen(true)}>{t('dash.detail.verifyPacketUsb')}</button>
          </form>
          <ScannerModal open={scanOpen} expectedStage={2} signKey={S.auth?.routeKeyHex || null}
            myFacility={S.auth?.user?.facility_id} myRole={S.auth?.user?.role || S.state.role} expectedSpecimenId={spec.id}
            labReceipt
            onClose={() => setScanOpen(false)}
            onVerified={(text, a) => { if (a.payload?.v !== 2 && a.payload.id !== spec.id && onSelectSpecimen) onSelectSpecimen(a.payload.id); setScanOk(a); }} />
          {scanOk && scanOk.payload?.v === 2 && (
            <div className="packet-verify-card" data-testid="specimen-packet-card" style={{ border: '1px solid #a7f3d0', background: '#f4faf8', borderRadius: 10, padding: '10px 12px', margin: '10px 0 0' }}>
              <strong>{t('dash.detail.packetCardTitle', { pkg: scanOk.payload.pkg })}</strong> · {t('dash.detail.packet.qrTubeVerified')}
              <div className="small" style={{ marginTop: 6, lineHeight: 1.6 }}>
                <div><strong>{t('dash.detail.packet.dispatcher')}:</strong> {scanOk.payload.dsp} <span className="muted">({scanOk.payload.from})</span></div>
                <div><strong>{t('dash.detail.packet.destination')}:</strong> {scanOk.payload.to} · <strong>{t('dash.detail.packet.expectedTubes')}:</strong> {scanOk.payload.ids.join(', ')}</div>
              </div>
            </div>
          )}
          {scanOk && scanOk.payload?.v !== 2 && <div className="msg ok" data-testid="qr-verified-badge" style={{marginTop:10}}>✓ {t('dash.detail.qrVerified', { id: scanOk.payload.id, stage: scanOk.payload.st })}</div>}
        </div>
      )}
      {spec.status==='WITH_COURIER' && role==='courier' && (
        <div className="action-box"><h4>{t('dash.detail.recordTempTitle')}</h4>
          <p>{t('dash.detail.recordTempBody', { window: windowLabel })}{window.doNotRefrigerate && !frozenWindow ? ` ${t('dash.detail.doNotIce')}` : ''}</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.recordTemp(spec.id, tempInput));}}>
            <label className="field"><span>{t('dash.detail.transitTemp')}</span><input type="number" step="0.1" value={tempInput} onChange={e=>setTempInput(e.target.value)} required/></label>
            <button className="btn btn-outline" type="submit">{t('dash.detail.recordTransit')}</button>
          </form></div>
      )}
      {spec.status==='RECEIVED' && role==='labtech' && (
        <div className="action-box" data-testid="arrival-temp-check"><h4><IconThermo size={17}/> {t('dash.detail.arrivalTitle')}</h4>
          <p>{t('dash.detail.arrivalBody', { window: windowLabel })}{window.doNotRefrigerate && !frozenWindow ? ` ${t('dash.detail.arrivalNoIce')}` : ''}</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.recordTemp(spec.id, tempInput));}}>
            <label className="field"><span>{t('dash.detail.arrivalTemp')}</span><input type="number" step="0.1" value={tempInput} onChange={e=>setTempInput(e.target.value)} aria-describedby="arrival-verdict" required/></label>
            <span id="arrival-verdict" data-testid="arrival-temp-verdict" className={`status ${!arrivalEntered ? '' : arrivalPass ? 'AUTHORISED' : 'REJECTED'}`} style={{padding:'10px 14px'}}>
              {!arrivalEntered ? t('dash.detail.enterTemp') : arrivalPass ? t('dash.detail.passVerdict', { temp: arrivalTemp, window: windowLabel }) : t('dash.detail.failVerdict', { temp: arrivalTemp, window: windowLabel })}
            </span>
            <button className="btn btn-teal" type="submit">{t('dash.detail.recordArrival')}</button>
          </form></div>
      )}
      {spec.status==='WITH_COURIER' && role==='courier' && (
        <div className="action-box"><h4>{t('dash.detail.delayTitle')}</h4>
          <p>{t('dash.detail.delayBody')}</p>
          <form className="inline-form" onSubmit={e=>{e.preventDefault(); act(()=>S.reportDelay(spec.id, { reason: delayReason, landmark })); setLandmark('');}}>
            <label className="field"><span>{t('dash.detail.reason')}</span><select value={delayReason} onChange={e=>setDelayReason(e.target.value)}>{D.DELAY_REASONS.map(r=><option key={r}>{r}</option>)}</select></label>
            <label className="field"><span>{t('dash.detail.landmark')}</span><input value={landmark} onChange={e=>setLandmark(e.target.value)} placeholder="e.g. near Kusumpur bridge"/></label>
            <button className="btn btn-outline" type="submit">{t('dash.detail.reportDelay')}</button>
          </form>
          {spec.delays?.length > 0 && <p className="small" style={{marginTop:8}}>{spec.delays.map(d=>`${d.reason}${d.landmark?` ${t('dash.detail.near')} ${d.landmark}`:''} (${fmt(d.t)})`).join(' · ')}</p>}
        </div>
      )}
      {spec.status==='RECEIVED' && role==='labtech' && (
        <div className="action-box"><h4>{t('dash.detail.qcTitle')}</h4>
          <p>{t('dash.detail.qcBody', { volume: spec.volumeMl ?? '?', seal: spec.sealIntact ? t('dash.detail.sealIntact') : t('dash.detail.sealBroken') })}{spec.excursion ? ` — ⚠ ${t('dash.specimens.excursionFlag')}` : ''}. {t('dash.detail.qcTerminalNote')}</p>
          <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'flex-end'}}>
            <button className="btn btn-teal" onClick={() => act(() => S.qcAccept(spec.id))}>{t('dash.detail.qcAccept')}</button>
            <label className="field" style={{margin:0,flex:1,minWidth:200}}><span>{t('dash.detail.rejectionReason')}</span>
              <select data-testid="rj-reason-select" value={qcReason} onChange={e=>setQcReason(e.target.value)}>
                {D.REJECTION_REASONS.map(r=><option key={r.code} value={r.code}>{r.code}: {r.reason}</option>)}
              </select></label>
            <label className="field" style={{margin:0,flex:1,minWidth:170}}><span>{t('dash.detail.bmwRef')} <span className="small muted">({t('common.optional')})</span></span>
              <input data-testid="bmw-bag-ref" value={bmwBagRef} onChange={e=>setBmwBagRef(e.target.value)} placeholder="BMW-BAG-2026-0042" /></label>
            <button className="btn btn-red" onClick={() => act(() => S.qcReject(spec.id, qcReason, bmwBagRef))}>{t('dash.detail.qcReject')}</button>
          </div>
          {selectedRejection && (
            <div className="rj-guidance" data-testid="rj-guidance">
              <strong>{selectedRejection.code}: {selectedRejection.reason}</strong>
              <span><b>{t('dash.detail.typicalCause')}:</b> {selectedRejection.typical_cause}</span>
              <span><b>{t('dash.detail.requiredFollowUp')}:</b> {selectedRejection.required_follow_up}</span>
              <span><b>{t('dash.detail.decisionMaker')}:</b> {selectedRejection.required_decision_maker}</span>
            </div>
          )}
        </div>
      )}
      {spec.status==='REJECTED' && (
        <div className="qc-lock-card" data-testid="qc-lock-card">
          <div className="qc-lock-head">
            <strong>✗ {t('dash.detail.rejectedAtQc', { code: spec.qc?.code ? `${spec.qc.code}: ` : '', reason: spec.qc?.reason })}</strong>
            <span className="locked-pill">🔒 {t('dash.detail.authoriseLocked')}</span>
          </div>
          <div className="small" style={{color:'#7F1D1D'}}>
            {t('roles.LAB_TECH')}: {spec.qc?.by} · {fmt(spec.qc?.at)} · {t('dash.detail.terminalNote')}
            {t('dash.detail.terminalNote2')}
          </div>
          {spec.qc?.bmwBagRef && <div className="small" data-testid="qc-bmw-ref" style={{marginTop:8,color:'#7F1D1D'}}>
            {t('dash.detail.bmwDisposal')}: <strong className="hash-mono">{spec.qc.bmwBagRef}</strong> — {t('dash.detail.bmwNote')}
          </div>}
        </div>)}
      {spec.status==='QC_ACCEPTED' && role==='labtech' && (
        <div className="action-box"><h4>{t('dash.detail.enterResultTitle')}</h4>
          <p>{t('dash.detail.enterResultBody')}</p>
          {rule && (
            <div className="lab-spec-ref" data-testid="lab-spec-reference">
              <span><b>{t('dash.detail.packet.container')}</b>{rule.container || rule.container_name || '—'}</span>
              <span><b>{t('dash.detail.packet.specimen')}</b>{rule.specimen_type || '—'}</span>
              <span><b>{t('dash.detail.packet.minVolume')}</b>{D.minVolumeFor(spec.testType)} mL</span>
              <span><b>{t('dash.detail.packet.storage')}</b>{windowLabel}</span>
            </div>
          )}
          <form onSubmit={e=>{e.preventDefault(); act(()=>S.enterResult(spec.id, resultInput)); setResultInput('');}}>
            <label className="field"><span>{t('dash.detail.resultLabel')}</span>
              <textarea rows={3} value={resultInput} onChange={e=>setResultInput(e.target.value)} placeholder="e.g. Hb 12.1 g/dL — within reference range" required/></label>
            <button className="btn btn-teal" type="submit">{t('dash.detail.lockResult')}</button>
          </form></div>
      )}
      {spec.status==='RESULT_LOCKED' && (
        <div className="action-box"><h4>{t('dash.detail.lockedTitle')}</h4>
          {role === 'pathologist' ? (
            <>
              {showResultValue && <p style={{color:'var(--ink)',fontSize:15}}>{spec.result}</p>}
              <p className="small">{t('dash.detail.lockHashPrefix')} <span className="hash-mono">{shortHash(spec.resultHash,14)}</span> · {t('dash.detail.pathologist2faRequired')}</p>
              {canUseDiagnosticChecklist(S.state.role) && (() => {
                const p = checklistProgress(S.diagChecklist(spec).items);
                return p.criticalPending > 0 ? (
                  <div className="msg err" data-testid="authorise-advisory" style={{marginTop:8}}>
                    {t('checklist.advisory', { count: p.criticalPending })}
                  </div>
                ) : null;
              })()}
              <label className="field" style={{maxWidth:240}}><span>{t('dash.detail.pathologist2fa')}</span>
                <input data-testid="path-2fa-input" inputMode="numeric" value={twoFa} onChange={e => setTwoFa(e.target.value)} placeholder={t('dash.detail.otpPlaceholder')} /></label>
              <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
                <button className="btn btn-teal" onClick={() => act(() => S.authorise(spec.id, twoFa))}>{t('dash.detail.authoriseReport')}</button>
                <button className="btn btn-outline" onClick={() => act(() => S.quarantine(spec.id, 'integrity concern at review'))}>{t('dash.detail.quarantineInstead')}</button>
              </div>
            </>
          ) : (
            <p className="small" data-testid="result-locked-status">{t('dash.detail.lockedAwaiting')}</p>
          )}
        </div>
      )}
      {spec.status==='AUTHORISED' && <div className="msg ok" style={{marginTop:14}}>✓ {t('dash.detail.reportAuthorised', { by: spec.authorisedBy, date: fmt(spec.authorisedAt) })}. {t('dash.detail.patientsVerifyNote')} {showResultValue ? t('dash.detail.lockedResult', { result: spec.result }) : resultHiddenText}</div>}
      {spec.status==='QUARANTINED' && <div className="msg err" style={{marginTop:14}}>{t('dash.detail.quarantinedNote')}</div>}
      {(S.state.role==='supervisor') && (
        <div className="action-box" style={{borderColor:'#274156',background:'#f2f6fa'}}><h4>{t('dash.detail.supervisorTitle')}</h4>
          <p>{t('dash.detail.supervisorShort')}</p>
          <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'flex-end'}}>
            <button className="btn btn-teal" onClick={() => act(() => S.orderRecollection(spec.id))}>{t('dash.detail.orderRecollection')}</button>
            <label className="field" style={{margin:0}}><span>{t('dash.detail.reassignToLab')}</span><select value={reLab} onChange={e=>setReLab(e.target.value)}>{D.LABS.map(l=><option key={l}>{l}</option>)}</select></label>
            <label className="field" style={{margin:0}}><span>{t('dash.detail.orNewCourier')}</span><input value={reCourier} onChange={e=>setReCourier(e.target.value)} placeholder="e.g. Suresh (rider 2)"/></label>
            <button className="btn btn-outline" onClick={() => act(() => S.reassign(spec.id, { toLab: reLab, toCourier: reCourier }))}>{t('dash.revoke.reassign')}</button>
          </div></div>
      )}
      {['COLLECTED','WITH_COURIER','RECEIVED','QC_ACCEPTED'].includes(spec.status) && ['labtech','pathologist','supervisor','auditor'].includes(role) && (
        <div style={{marginTop:14}}><button className="btn btn-outline btn-sm" onClick={() => act(() => S.quarantine(spec.id, spec.excursion ? 'cold-chain excursion' : 'damaged/leaking tube'))}>{t('dash.detail.quarantineSpecimen')}</button></div>
      )}

      <h4 style={{margin:'20px 0 2px'}}>{t('dash.detail.timelineTitle')}</h4>
      <ul className="timeline">
        {events.map(ev => <li key={ev.seq}><span className="ev">{t(`event.${ev.type}`, null, ev.type.replace(/_/g,' '))}</span> — {redactPayloadForRole(ev.payload, S.state.role, t)}
          <div className="meta">{fmt(ev.ts)} · {ev.actor} ({t(`demoRole.${ev.role}`, null, D.ROLES[ev.role]?.label)}) · seq {ev.seq} · <span className="hash-mono">{shortHash(ev.hash,8)}</span> · {ev.sync}</div></li>)}
      </ul>
    </div>
  );
}

/* ---- Diagnostic To-Do Checklist card (clinician assistance, MDR-safe:
 *    shows catalog-driven checks; the clinician decides every step) ---- */
function DiagnosticTodoCard({ spec, S, t, newTodo, setNewTodo }) {
  const built = S.diagChecklist(spec);
  if (built.restricted || !built.items.length) return null;
  const progress = checklistProgress(built.items);
  const submitCustom = (e) => {
    e.preventDefault();
    const label = String(newTodo || '').trim();
    if (!label) return;
    if (S.addDiagTodo(spec.id, label)) setNewTodo('');
  };
  return (
    <div className="diag-todo-card" data-testid="diagnostic-todo-card">
      <div className="diag-todo-head">
        <div>
          <span className="pill">{t('checklist.pill')}</span>
          <h4 style={{ margin: '8px 0 4px' }}>{t('checklist.title')}</h4>
          <span className="small muted">{t('checklist.sub')}</span>
        </div>
        <div className="diag-todo-progress" data-testid="diagnostic-todo-progress">
          <strong>{t('checklist.progress', { done: progress.done, total: progress.total })}</strong>
          {progress.criticalPending > 0
            ? <span className="diag-critical-pill">{t('checklist.criticalPending', { count: progress.criticalPending })}</span>
            : <span className="diag-critical-pill ok">✓</span>}
        </div>
      </div>
      <ol className="diag-todo-list">
        {built.items.map(item => {
          const title = item.kind === 'custom' ? item.label : t(item.titleKey);
          const detail = item.detailKey ? t(item.detailKey, item.detailVars || {}) : null;
          const auto = item.auto;
          return (
            <li key={item.id} className={`diag-todo-item${item.done ? ' done' : ''}`} data-testid={`diag-item-${item.id}`}>
              <span className={`diag-todo-check${auto ? ' auto' : ''}`} aria-hidden>{item.done ? '✓' : auto ? '○' : '○'}</span>
              <span className="diag-todo-copy">
                <span className="diag-todo-title">
                  {title}
                  {auto
                    ? <em className="diag-tag">{t('checklist.autoTag')}</em>
                    : <em className="diag-tag manual">{t('checklist.manualTag')}</em>}
                  {item.kind === 'custom' && <em className="diag-tag custom">{t('checklist.customTag')}</em>}
                  {item.critical && !item.done && <em className="diag-tag crit">!</em>}
                </span>
                {detail && <span className="diag-todo-detail">{detail}</span>}
                {(item.notes || []).filter(Boolean).map((n, i) => <span key={i} className="diag-todo-note small muted">{n}</span>)}
                {!auto && item.done && item.doneBy && (
                  <span className="diag-todo-note small muted">{t('checklist.addedBy', { by: item.doneBy, at: item.doneAt || '' })}</span>
                )}
              </span>
              {!auto && (
                <button type="button" className={`btn ${item.done ? 'btn-outline' : 'btn-teal'} btn-sm diag-todo-btn`}
                  data-testid={`diag-toggle-${item.id}`}
                  aria-label={item.done ? t('checklist.reopen') : t('checklist.complete')}
                  onClick={() => S.toggleDiagTodo(spec.id, item.id, !item.done)}>
                  {item.done ? t('checklist.reopen') : t('checklist.complete')}
                </button>
              )}
            </li>
          );
        })}
      </ol>
      <form className="diag-todo-form" onSubmit={submitCustom}>
        <label className="visually-hidden" htmlFor={`diag-add-${spec.id}`}>{t('checklist.addPlaceholder')}</label>
        <input id={`diag-add-${spec.id}`} data-testid="diag-custom-input" value={newTodo}
          onChange={e => setNewTodo(e.target.value)} maxLength={200} placeholder={t('checklist.addPlaceholder')} />
        <button className="btn btn-teal btn-sm" type="submit" data-testid="diag-custom-add" disabled={!String(newTodo || '').trim()}>
          {t('checklist.addBtn')}
        </button>
      </form>
      <p className="small muted" style={{ margin: '8px 0 0' }}>{t('checklist.samd')}</p>
    </div>
  );
}

function PatientHandoutSlip({ handout, onClose }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  if (!handout) return null;
  const text = t('dash.handout.copyText', {
    pid: handout.pid, barcode: handout.barcode,
  });
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setCopied('failed'); setTimeout(() => setCopied(false), 2000); }
  };
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={t('dash.handout.aria')}>
      <div className="modal-card handout-card" id="handout-slip" data-testid="handout-slip">
        <div className="print-head">{t('dash.handout.head')}</div>
        {handout.name && <div className="handout-name">{handout.name}</div>}
        <div className="handout-row"><span>{t('dash.handout.pid')}</span><strong className="hash-mono" data-testid="handout-pid">{handout.pid}</strong></div>
        <div className="handout-row"><span>{t('dash.handout.barcode')}</span><strong className="hash-mono" data-testid="handout-barcode">{handout.barcode}</strong></div>
        <div className="handout-barcode"><RealBarcode text={handout.barcode} height={48}/></div>
        <div className="handout-row"><span>{t('tools.print.testType')}</span><strong>{handout.testType}</strong></div>
        <div className="handout-row"><span>{t('dash.handout.facility')}</span><strong>{handout.phc}</strong></div>
        <p className="small muted">{t('dash.handout.keepNote')}</p>
        <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
          <button className="btn btn-teal btn-sm" type="button" data-testid="handout-copy" onClick={copy}>{copied === true ? t('common.copied') : copied === 'failed' ? t('dash.handout.copyFailed') : `⧉ ${t('dash.handout.copySlip')}`}</button>
          <button className="btn btn-outline btn-sm" type="button" data-testid="handout-print" onClick={() => window.print()}>🖨 {t('dash.handout.printSlip')}</button>
          <button className="btn btn-outline btn-sm" type="button" data-testid="handout-close" onClick={onClose}>{t('common.close')}</button>
        </div>
      </div>
    </div>
  );
}
