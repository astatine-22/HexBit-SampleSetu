// Diagnostic To-Do Checklist tests — per-test generation (notifiable flag,
// min_volume, sensitive categories), manual toggling/custom items with actor
// attribution, role restrictions, the HTTP persistence endpoint (RBAC +
// upsert + audit attribution) and i18n key coverage for the new strings.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildDiagnosticChecklist, checklistProgress, canUseDiagnosticChecklist,
  checklistApplies, toggleChecklistItem, addCustomChecklistItem, pendingDiagnosisQueue,
} from '../src/lib/diagnosticChecklist.js';
import * as D from '../src/lib/domain.js';
import { createPool, createServer } from '../server/index.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import { ensureTestDb, testDbUrl } from './_db.js';

/* ---------- fixture helpers ---------- */

const baseSpec = (over = {}) => ({
  id: 'BC-90001',
  testType: 'Complete Blood Count with Differential',
  patCode: 'PAT-DHR-T2D5V',
  phc: 'Dharampur CHC',
  status: 'RECEIVED',
  receivedAt: new Date().toISOString(),
  receivedBy: 'meena.joshi@districtlab.sample-setu',
  sealIntact: true,
  volumeMl: 5,
  tempReadings: [{ temp: 4.2, note: 'in transit', ts: new Date().toISOString() }],
  excursion: false,
  qc: null,
  resultHash: null,
  authorisedBy: null,
  ...over,
});

let URL_DB = testDbUrl();
let pool, dbOk = false, base, server;
before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# checklist tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  await pool.query('TRUNCATE custody_events, specimens, device_keys, users RESTART IDENTITY CASCADE');
  await seedUsers(pool);
  server = createServer(pool);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool?.end(); });
const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };

/* ---------- per-test checklist generation (pure) ---------- */

test('checklist exists only from lab receipt (RECEIVED or later), never in transit', () => {
  assert.equal(checklistApplies(baseSpec({ status: 'COLLECTED', receivedAt: null })), false);
  assert.equal(checklistApplies(baseSpec({ status: 'WITH_COURIER', receivedAt: null })), false);
  assert.equal(checklistApplies(baseSpec({ status: 'RECEIVED' })), true);
  assert.equal(checklistApplies(baseSpec({ status: 'QC_ACCEPTED' })), true);
  assert.equal(checklistApplies(baseSpec({ status: 'RESULT_LOCKED' })), true);
  assert.equal(checklistApplies(baseSpec({ status: 'AUTHORISED' })), true);
  // terminal branches keep the list visible so the clinician sees the lock note
  assert.equal(checklistApplies(baseSpec({ status: 'QUARANTINED' })), true);
  assert.equal(checklistApplies(baseSpec({ status: 'REJECTED' })), true);
});

test('per-test generation: cold-chain, container/volume, QC, result, authorise items', () => {
  const { items, restricted } = buildDiagnosticChecklist(baseSpec(), { role: 'labtech' });
  assert.equal(restricted, false);
  const byId = Object.fromEntries(items.map(i => [i.id, i]));
  // (a) arrival & cold-chain: 4.2°C within 2–8 → auto-done
  assert.equal(byId['arrival-coldchain'].auto, true);
  assert.equal(byId['arrival-coldchain'].done, true);
  assert.equal(byId['arrival-coldchain'].critical, true);
  // (b) container/seal/volume: seal intact + 5mL ≥ min → done
  const rule = D.lookupTestRule(baseSpec().testType);
  assert.ok(rule && rule.min_volume_ml > 0, 'catalog min_volume_ml drives the check');
  assert.equal(byId['container-seal-volume'].done, true);
  // under-volume specimen → container check incomplete + warning detail
  const under = buildDiagnosticChecklist(baseSpec({ volumeMl: 0.1 }), { role: 'labtech' }).items.find(i => i.id === 'container-seal-volume');
  assert.equal(under.done, false);
  assert.equal(under.detailKey, 'checklist.detail.volumeShort');
  // broken seal likewise
  const broken = buildDiagnosticChecklist(baseSpec({ sealIntact: false }), { role: 'labtech' }).items.find(i => i.id === 'container-seal-volume');
  assert.equal(broken.done, false);
  assert.equal(broken.detailKey, 'checklist.detail.sealBroken');
  // (c) handling/stability is a manual review item, never auto
  assert.equal(byId['handling-stability'].auto, false);
  assert.equal(byId['handling-stability'].done, false);
  assert.ok(byId['handling-stability'].notes.length >= 1, 'turnaround/handling notes surfaced');
  // (d) QC pending at RECEIVED; auto-done at QC_ACCEPTED
  assert.equal(byId['lab-qc-signoff'].done, false);
  const afterQc = buildDiagnosticChecklist(baseSpec({ status: 'QC_ACCEPTED', qc: { by: 'Meena', reason: '' } }), { role: 'labtech' }).items.find(i => i.id === 'lab-qc-signoff');
  assert.equal(afterQc.done, true);
  // REJECTED shows the terminal lock
  const rejected = buildDiagnosticChecklist(baseSpec({ status: 'REJECTED', qc: { reason: 'Clotted' } }), { role: 'labtech' }).items.find(i => i.id === 'lab-qc-signoff');
  assert.equal(rejected.detailKey, 'checklist.detail.qcRejected');
  assert.equal(rejected.done, false);
  // (e)+(f) result lock and authorisation track workflow state
  const authored = buildDiagnosticChecklist(baseSpec({ status: 'AUTHORISED', authorisedBy: 'Dr. Rao', resultHash: 'a'.repeat(64) }), { role: 'pathologist' }).items;
  assert.equal(authored.find(i => i.id === 'analysis-result-lock').done, true);
  assert.equal(authored.find(i => i.id === 'clinical-review-authorise').done, true);
});

test('excursion flag keeps the cold-chain item open with a warning detail', () => {
  const item = buildDiagnosticChecklist(baseSpec({ excursion: true }), { role: 'labtech' }).items.find(i => i.id === 'arrival-coldchain');
  assert.equal(item.done, false);
  assert.equal(item.detailKey, 'checklist.detail.excursion');
});

test('conditional compliance: notifiable-disease and sensitive-category items appear only when the catalog says so', () => {
  // HIV screening is sensitive (HIV category) → confidentiality item present
  const hiv = buildDiagnosticChecklist(baseSpec({ testType: 'HIV-1/2 Antigen-Antibody Screen / NAAT' }), { role: 'pathologist' });
  assert.ok(hiv.items.some(i => i.id === 'sensitivity-confidentiality' && i.critical), 'sensitive test adds confidentiality to-do');
  // a plain CBC has neither item
  const cbc = buildDiagnosticChecklist(baseSpec(), { role: 'labtech' });
  assert.ok(!cbc.items.some(i => i.id === 'sensitivity-confidentiality'));
  assert.ok(!cbc.items.some(i => i.id === 'notifiable-reporting'));
  // a notifiable-disease test (typhoid is notifiable in this catalog) → reporting item
  const typhoid = buildDiagnosticChecklist(baseSpec({ testType: 'Typhoid Widal Test' }), { role: 'labtech' });
  const notif = typhoid.items.find(i => i.id === 'notifiable-reporting');
  if (notif) {
    assert.equal(notif.kind, 'manual');
    assert.equal(notif.critical, true);
  } else {
    // catalog may not flag widal; assert via the catalog rule directly
    assert.notEqual(D.lookupTestRule('Typhoid Widal Test')?.notifiable_disease_flag, true);
  }
});

test('manual toggle records actor, role and timestamp; auto items cannot be toggled', () => {
  const spec = baseSpec();
  const next = toggleChecklistItem(spec, 'handling-stability', { actor: 'Dr. S. Rao', role: 'pathologist', done: true, ts: '2026-12-12T03:00:00.000Z' });
  const rec = next.testChecklist.manual['handling-stability'];
  assert.equal(rec.done, true);
  assert.equal(rec.doneBy, 'Dr. S. Rao');
  assert.equal(rec.doneRole, 'pathologist');
  assert.equal(rec.doneAt, '2026-12-12T03:00:00.000Z');
  // the built list reflects the manual state
  const built = buildDiagnosticChecklist(next, { role: 'pathologist' });
  assert.equal(built.items.find(i => i.id === 'handling-stability').done, true);
  // reopening works too
  const reopened = toggleChecklistItem(next, 'handling-stability', { actor: 'Dr. S. Rao', role: 'pathologist', done: false });
  assert.equal(reopened.testChecklist.manual['handling-stability'].done, false);
  // auto items refuse manual toggles
  assert.throws(() => toggleChecklistItem(spec, 'lab-qc-signoff', { actor: 'X', role: 'labtech' }), /automatically/);
  assert.throws(() => toggleChecklistItem(spec, 'no-such-item', { actor: 'X', role: 'labtech' }), /Unknown checklist item/);
});

test('custom follow-up items can be added, tracked and re-toggled; custom labels are bounded', () => {
  const spec = baseSpec();
  const a = addCustomChecklistItem(spec, 'Repeat smear on day 3', { actor: 'Meena Joshi', role: 'labtech' });
  const b = addCustomChecklistItem(a, 'Correlate with clinical history', { actor: 'Meena Joshi', role: 'labtech' });
  const built = buildDiagnosticChecklist(b, { role: 'labtech' });
  const customs = built.items.filter(i => i.kind === 'custom');
  assert.deepEqual(customs.map(c => c.label), ['Repeat smear on day 3', 'Correlate with clinical history']);
  assert.equal(customs.every(c => !c.auto && !c.done), true);
  // toggle a custom item
  const done = toggleChecklistItem(b, 'custom-1', { actor: 'Dr. Rao', role: 'pathologist', done: true });
  assert.equal(done.testChecklist.custom.find(c => c.id === 'custom-1').done, true);
  // validation
  assert.throws(() => addCustomChecklistItem(b, '   ', { actor: 'X', role: 'labtech' }), /Describe/);
  assert.throws(() => addCustomChecklistItem(b, 'x'.repeat(201), { actor: 'X', role: 'labtech' }), /200 characters/);
});

test('RBAC: only labtech/pathologist/supervisor may use the checklist; courier and auditor are restricted', () => {
  const spec = baseSpec();
  assert.equal(canUseDiagnosticChecklist('labtech'), true);
  assert.equal(canUseDiagnosticChecklist('pathologist'), true);
  assert.equal(canUseDiagnosticChecklist('supervisor'), true);
  assert.equal(canUseDiagnosticChecklist('courier'), false);
  assert.equal(canUseDiagnosticChecklist('auditor'), false);
  assert.equal(canUseDiagnosticChecklist('collector'), false);
  // restricted view: no clinical items leak to courier/auditor
  assert.equal(buildDiagnosticChecklist(spec, { role: 'courier' }).restricted, true);
  assert.deepEqual(buildDiagnosticChecklist(spec, { role: 'courier' }).items, []);
  assert.deepEqual(buildDiagnosticChecklist(spec, { role: 'auditor' }).items, []);
  // toggles/adds refuse non-clinical roles
  assert.throws(() => toggleChecklistItem(spec, 'handling-stability', { actor: 'Ravi', role: 'courier' }), /LAB_TECH, PATHOLOGIST or SUPERVISOR_MO/);
  assert.throws(() => addCustomChecklistItem(spec, 'x', { actor: 'K. Das', role: 'auditor' }), /LAB_TECH, PATHOLOGIST or SUPERVISOR_MO/);
});

test('progress + pending-diagnosis queue only count clinical attention', () => {
  const received = checklistProgress(buildDiagnosticChecklist(baseSpec(), { role: 'labtech' }).items);
  assert.ok(received.total >= 6, 'at least six standard items');
  assert.ok(received.done < received.total, 'RECEIVED still has pending work');
  assert.ok(received.pendingManual >= 1);
  const specimens = [
    baseSpec({ id: 'BC-90001', status: 'RECEIVED' }),
    baseSpec({ id: 'BC-90002', status: 'AUTHORISED' }), // manual review not yet recorded → still queued
    baseSpec({ id: 'BC-90003', status: 'COLLECTED', receivedAt: null }), // not yet at the lab — never queued
  ];
  const queue = pendingDiagnosisQueue(specimens, { role: 'labtech' });
  assert.deepEqual(queue.map(q => q.spec.id), ['BC-90001', 'BC-90002'], 'only received specimens with open manual work appear');
  // once every manual item is recorded done, the specimen drops out of the queue
  const spec2 = specimens[1];
  const built = buildDiagnosticChecklist(spec2, { role: 'labtech' });
  let done = spec2;
  for (const item of built.items.filter(i => !i.auto && !i.done)) {
    done = toggleChecklistItem(done, item.id, { actor: 'Dr. Rao', role: 'pathologist', done: true });
  }
  assert.deepEqual(pendingDiagnosisQueue([specimens[0], done, specimens[2]], { role: 'labtech' }).map(q => q.spec.id), ['BC-90001']);
  assert.deepEqual(pendingDiagnosisQueue(specimens, { role: 'courier' }), [], 'queue hidden from couriers');
});

/* ---------- HTTP persistence endpoint (RBAC + attribution) ---------- */

test('POST/GET /api/checklist: clinical roles persist with attribution; courier/auditor get 403', async (t) => {
  if (!guard(t)) return;
  const loginAs = async (email, device) => (await (await fetch(`${base}/api/auth/login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: DEMO_PASSWORD, device_id: device }) })).json());
  const lab = await loginAs('meena.joshi@districtlab.sample-setu', 'dev-cl-lab');
  const courier = await loginAs('ravi.kumar@sample-setu', 'dev-cl-courier');
  const post = (tok, body) => fetch(`${base}/api/checklist`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });

  // validation first
  assert.equal((await post(lab.token, {})).status, 400);
  assert.equal((await post(lab.token, { specimen_id: 'BC-1', item_id: '' })).status, 400);
  assert.equal((await post(lab.token, { specimen_id: 'BC-1', item_id: 'x', kind: 'custom' })).status, 400, 'custom needs label');

  // LAB_TECH can toggle, then SUPERVISOR reads it back with attribution
  const r1 = await post(lab.token, { specimen_id: 'BC-95001', item_id: 'handling-stability', kind: 'manual', done: true, done_at: '2026-12-12T03:00:00.000Z' });
  assert.equal(r1.status, 200);
  const b1 = await r1.json();
  assert.equal(b1.done, true);
  assert.equal(b1.done_by, 'meena.joshi@districtlab.sample-setu');
  assert.equal(b1.done_role, 'LAB_TECH');

  // courier and auditor are refused (clinical content + test names)
  assert.equal((await post(courier.token, { specimen_id: 'BC-95001', item_id: 'x' })).status, 403);

  // GET restricted to clinical roles too
  const get = (tok, id) => fetch(`${base}/api/checklist/${id}`, { headers: { Authorization: `Bearer ${tok}` } });
  const rGet = await get(lab.token, 'BC-95001');
  assert.equal(rGet.status, 200);
  const list = (await rGet.json()).items;
  assert.ok(list.some(i => i.item_id === 'handling-stability' && i.done === true));
  assert.equal((await get(courier.token, 'BC-95001')).status, 403);

  // upsert semantics: same key overwrites
  const r2 = await post(lab.token, { specimen_id: 'BC-95001', item_id: 'handling-stability', kind: 'manual', done: false });
  assert.equal(r2.status, 200);
  const list2 = (await (await get(lab.token, 'BC-95001')).json()).items;
  assert.equal(list2.find(i => i.item_id === 'handling-stability').done, false);
});

/* ---------- i18n coverage for the new checklist strings ---------- */

test('i18n: checklist keys exist in every locale with en-parity placeholders and real translations', () => {
  const load = l => JSON.parse(readFileSync(new URL(`../src/locales/${l}.json`, import.meta.url), 'utf8'));
  const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) =>
    v && typeof v === 'object' ? flat(v, p ? `${p}.${k}` : k) : [p ? `${p}.${k}` : k]);
  const get = (d, k) => k.split('.').reduce((n, x) => (n && typeof n === 'object') ? n[x] : undefined, d);
  const varsOf = s => [...String(s).matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map(m => m[1]).sort().join(',');
  const en = load('en');
  const enChecklist = flat(en.checklist).sort().join('\n');
  assert.ok(enChecklist.split('\n').length >= 40, 'substantial checklist catalog');
  const LOCALES = ['en','hi','mr','hne','bn','te','ta','gu','kn','ml','or','pa','as','ur'];
  for (const l of LOCALES) {
    const dict = load(l);
    // full key parity with en's checklist section
    assert.equal(flat(dict.checklist).sort().join('\n'), enChecklist, `${l} checklist keys match en exactly`);
    for (const k of flat(dict.checklist)) {
      const v = get(dict.checklist, k);
      assert.equal(typeof v === 'string' && v.trim().length > 0, true, `${l}:${k} non-empty`);
      assert.equal(varsOf(v), varsOf(get(en.checklist, k)), `${l}:${k} placeholders match en`);
      if (l !== 'en') {
        assert.notEqual(v, get(en.checklist, k), `${l}:${k} must not be an untranslated English leftover`);
      }
    }
  }
});
