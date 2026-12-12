// Diagnostic To-Do Checklist — MDR 2017 SaMD-safe clinical work assistance.
// PURE library: generates a per-test, per-specimen to-do list from the
// reference catalog and applies clinician manual toggles. It never diagnoses,
// never fills results, never rejects specimens, and never touches the
// hash-chained custody ledger (it is clinical task state, not custody
// evidence) — that keeps sync integrity and existing tests intact.
import {
  lookupTestRule, tempWindowFor, minVolumeFor, sensitiveCategoryFor,
  normalizeViewRole, STATUSES,
} from './domain.js';

/** Frontend roles allowed to see/use the diagnostic checklist.
 *  COURIER and DISTRICT_ADMIN (auditor) are excluded: couriers must not see
 *  clinical test names, and auditors see only redacted projections. */
const CHECKLIST_ROLES = new Set(['labtech', 'pathologist', 'supervisor']);
export const canUseDiagnosticChecklist = role => CHECKLIST_ROLES.has(normalizeViewRole(role));

/** Server roles mirrored for persistence/redaction on the backend. */
export const CHECKLIST_SERVER_ROLES = new Set(['LAB_TECH', 'PATHOLOGIST', 'SUPERVISOR_MO']);

/** Statuses from lab receipt onwards — the checklist exists only then.
 *  REJECTED / QUARANTINED keep it visible so the terminal lock is shown. */
export const CHECKLIST_STATUSES = new Set(['RECEIVED', 'QC_ACCEPTED', 'RESULT_LOCKED', 'AUTHORISED', 'REJECTED', 'QUARANTINED']);
export const checklistApplies = spec => Boolean(spec && CHECKLIST_STATUSES.has(spec.status) && spec.receivedAt);

function lastReading(spec) {
  return spec.tempReadings?.length ? spec.tempReadings[spec.tempReadings.length - 1] : null;
}

/** Build the structured, test-specific diagnostic to-do list.
 *  Returns { items, rule, restricted } — restricted:true means the role may
 *  not see clinical checklist content at all (courier/auditor). */
export function buildDiagnosticChecklist(spec, { role = 'labtech' } = {}) {
  if (!checklistApplies(spec)) return { items: [], rule: null, restricted: !canUseDiagnosticChecklist(role) };
  if (!canUseDiagnosticChecklist(role)) return { items: [], rule: null, restricted: true };
  const rule = lookupTestRule(spec.testType);
  if (!rule) return { items: [], rule: null, restricted: false };
  const saved = spec.testChecklist || {};
  const manual = saved.manual || {};
  const custom = Array.isArray(saved.custom) ? saved.custom : [];
  const status = spec.status;
  const past = st => STATUSES.indexOf(status) >= STATUSES.indexOf(st);
  const mk = (item) => {
    const rec = manual[item.id];
    // auto items derive completion from workflow state; manual items read the
    // clinician's own recorded toggle.
    const done = item.auto ? item.autoDone : Boolean(rec?.done);
    return { ...item, done, doneBy: rec?.doneBy || (item.auto ? item.autoDoneBy : null), doneRole: rec?.doneRole || null, doneAt: rec?.doneAt || null };
  };

  const items = [];

  // (a) Arrival & cold-chain check
  const window = tempWindowFor(rule.test_id);
  const reading = lastReading(spec);
  const tempInWindow = reading ? (Number(reading.temp) >= window.minC && Number(reading.temp) <= window.maxC) : false;
  items.push(mk({
    id: 'arrival-coldchain', kind: 'auto', critical: true, auto: true,
    autoDone: Boolean(reading) && tempInWindow && !spec.excursion,
    autoDoneBy: reading ? reading.note || null : null,
    titleKey: 'checklist.item.coldchain',
    detailKey: reading
      ? (spec.excursion ? 'checklist.detail.excursion' : tempInWindow ? 'checklist.detail.tempOk' : 'checklist.detail.tempOut')
      : 'checklist.detail.waitingTemp',
    detailVars: {
      temp: reading ? reading.temp : '—', min: window.minC, max: window.maxC,
      count: spec.tempReadings?.length || 0,
    },
  }));

  // (b) Container, seal & volume check
  const minVol = rule.min_volume_ml ?? minVolumeFor(rule.test_id) ?? 0;
  const volumeOk = Number.isFinite(Number(spec.volumeMl)) && Number(spec.volumeMl) >= minVol;
  const containerOk = spec.sealIntact === true;
  items.push(mk({
    id: 'container-seal-volume', kind: 'auto', critical: true, auto: true,
    autoDone: containerOk && volumeOk,
    autoDoneBy: spec.receivedBy || null,
    titleKey: 'checklist.item.container',
    detailKey: containerOk ? (volumeOk ? 'checklist.detail.containerOk' : 'checklist.detail.volumeShort') : 'checklist.detail.sealBroken',
    detailVars: { volume: spec.volumeMl ?? '—', min: minVol, container: rule.container || rule.container_name || '—' },
    notes: [rule.cautions, rule.shared_tube_rule].filter(Boolean),
  }));

  // (c) Test-specific handling & stability — catalog-driven, clinician confirms
  const handlingLines = [];
  if (rule.stability_fallback) {
    if (rule.stability_fallback.max_hours_to_testing_refrigerated) handlingLines.push(`max_hours_to_testing_refrigerated: ${rule.stability_fallback.max_hours_to_testing_refrigerated}`);
    if (rule.stability_fallback.special_handling) handlingLines.push(rule.stability_fallback.special_handling);
    if (rule.stability_fallback.transport_temperature_range) handlingLines.push(rule.stability_fallback.transport_temperature_range);
  }
  if (rule.light_sensitive || (rule.light_protection && !/^no$/i.test(rule.light_protection))) handlingLines.push('light-sensitive');
  if (rule.do_not_refrigerate) handlingLines.push('do_not_refrigerate');
  items.push(mk({
    id: 'handling-stability', kind: 'manual', critical: false, auto: false,
    titleKey: 'checklist.item.handling',
    detailKey: 'checklist.detail.handlingReview',
    detailVars: { turnaround: rule.turnaround_note || '—', lines: handlingLines.length },
    notes: [rule.turnaround_note, ...handlingLines].filter(Boolean),
  }));

  // (d) Lab QC sign-off — auto-tracks QC_ACCEPTED; terminal lock if REJECTED
  const rejected = status === 'REJECTED';
  items.push(mk({
    id: 'lab-qc-signoff', kind: 'auto', critical: true, auto: true,
    autoDone: past('QC_ACCEPTED') && !rejected,
    autoDoneBy: spec.qc?.by || null,
    titleKey: 'checklist.item.qc',
    detailKey: rejected ? 'checklist.detail.qcRejected' : past('QC_ACCEPTED') ? 'checklist.detail.qcDone' : 'checklist.detail.qcPending',
    detailVars: { reason: spec.qc?.reason || '' },
  }));

  // (e) Diagnostic analysis & result lock
  items.push(mk({
    id: 'analysis-result-lock', kind: 'auto', critical: true, auto: true,
    autoDone: past('RESULT_LOCKED'),
    autoDoneBy: null,
    titleKey: 'checklist.item.analysis',
    detailKey: past('RESULT_LOCKED') ? 'checklist.detail.resultDone' : 'checklist.detail.resultPending',
    detailVars: { hash: String(spec.resultHash || '').slice(0, 10) },
  }));

  // (f) Clinical review & report authorisation (PATHOLOGIST + 2FA)
  items.push(mk({
    id: 'clinical-review-authorise', kind: 'auto', critical: true, auto: true,
    autoDone: past('AUTHORISED'),
    autoDoneBy: spec.authorisedBy || null,
    titleKey: 'checklist.item.authorise',
    detailKey: past('AUTHORISED') ? 'checklist.detail.authorisedDone' : 'checklist.detail.authorisePending',
    detailVars: { by: spec.authorisedBy || '—' },
  }));

  // (g) Conditional compliance tasks
  if (rule.notifiable_disease_flag === true) {
    items.push(mk({
      id: 'notifiable-reporting', kind: 'manual', critical: true, auto: false,
      titleKey: 'checklist.item.notifiable',
      detailKey: 'checklist.detail.notifiable',
      detailVars: {},
    }));
  }
  const sensitivity = sensitiveCategoryFor(rule.test_id);
  if (sensitivity) {
    items.push(mk({
      id: 'sensitivity-confidentiality', kind: 'manual', critical: true, auto: false,
      titleKey: 'checklist.item.confidential',
      detailKey: 'checklist.detail.confidential',
      detailVars: { category: sensitivity, code: spec.patCode },
    }));
  }

  // clinician-added custom follow-ups
  for (const c of custom) {
    items.push(mk({
      id: c.id, kind: 'custom', critical: false, auto: false,
      titleKey: null, label: c.label,
      detailKey: null,
    }));
  }

  return { items, rule, restricted: false };
}

/** Progress summary for the banner / badge. */
export function checklistProgress(items) {
  const all = items || [];
  const done = all.filter(i => i.done).length;
  const manualItems = all.filter(i => !i.auto);
  const pendingManual = manualItems.filter(i => !i.done).length;
  const criticalPending = all.filter(i => i.critical && !i.done).length;
  return { total: all.length, done, manual: manualItems.length, pendingManual, criticalPending };
}

/** Apply a clinician's manual toggle. Pure: returns the next specimen object.
 *  Throws for wrong roles, auto items (workflow-owned) and unknown ids. */
export function toggleChecklistItem(spec, itemId, { actor, role, done = true, ts = null } = {}) {
  if (!canUseDiagnosticChecklist(role)) {
    throw new Error('Diagnostic checklist actions require LAB_TECH, PATHOLOGIST or SUPERVISOR_MO.');
  }
  const saved = spec.testChecklist || { manual: {}, custom: [] };
  const manual = { ...(saved.manual || {}) };
  const custom = Array.isArray(saved.custom) ? [...saved.custom] : [];
  const built = buildDiagnosticChecklist(spec, { role });
  const item = built.items.find(i => i.id === itemId);
  if (!item) throw new Error(`Unknown checklist item ${itemId}.`);
  if (item.auto) throw new Error(`Item ${itemId} tracks the custody workflow automatically and cannot be toggled manually.`);
  const stamp = { done: Boolean(done), doneBy: actor, doneRole: role, doneAt: ts ?? new Date().toISOString() };
  if (item.kind === 'custom') {
    const idx = custom.findIndex(c => c.id === itemId);
    if (idx >= 0) custom[idx] = { ...custom[idx], ...stamp };
  }
  manual[itemId] = stamp;
  return { ...spec, testChecklist: { ...saved, manual, custom } };
}

/** Add a clinician's custom follow-up to-do (e.g. "Repeat smear"). Pure. */
export function addCustomChecklistItem(spec, label, { actor, role, ts = null } = {}) {
  if (!canUseDiagnosticChecklist(role)) {
    throw new Error('Diagnostic checklist actions require LAB_TECH, PATHOLOGIST or SUPERVISOR_MO.');
  }
  const text = String(label || '').trim();
  if (!text) throw new Error('Describe the diagnostic follow-up task before adding it.');
  if (text.length > 200) throw new Error('Custom to-do must be 200 characters or fewer.');
  const saved = spec.testChecklist || { manual: {}, custom: [] };
  const custom = Array.isArray(saved.custom) ? [...saved.custom] : [];
  const existing = new Set(custom.map(c => c.id));
  let n = 1;
  while (existing.has(`custom-${n}`)) n += 1;
  custom.push({ id: `custom-${n}`, kind: 'custom', label: text, done: false, doneBy: actor, doneRole: role, doneAt: ts ?? new Date().toISOString() });
  return { ...spec, testChecklist: { ...saved, manual: { ...(saved.manual || {}) }, custom } };
}

/** Specimens that need lab attention: received at the lab (RECEIVED or later,
 *  including terminal states whose manual checks are still open) with
 *  unfinished diagnostic work. */
export function pendingDiagnosisQueue(specimens, { role } = {}) {
  if (!canUseDiagnosticChecklist(role)) return [];
  return specimens
    .filter(s => checklistApplies(s))
    .map(s => ({ spec: s, progress: checklistProgress(buildDiagnosticChecklist(s, { role }).items) }))
    .filter(({ progress }) => progress.pendingManual > 0 || progress.criticalPending > 0);
}
