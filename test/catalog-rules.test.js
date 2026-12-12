// Stage 1 — reference catalog extraction, clinical rules and DB seed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPool, createServer } from '../server/index.js';
import { migrate } from '../server/migrate.js';
import { seedUsers } from '../server/seed.js';
import * as D from '../src/lib/domain.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
const CATALOG_PATH = new URL('../src/lib/referenceCatalog.json', import.meta.url);
let pool, dbOk = false, server, base;
let catalog;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  catalog = JSON.parse(await readFile(CATALOG_PATH, 'utf8'));
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; }
  catch (e) { console.log(`# catalog tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  await migrate(pool, { log: () => {} });
  await pool.query('TRUNCATE facilities, test_catalog, rejection_reasons');
  await seedUsers(pool);
  server = createServer(pool, { env: { ...process.env, DEMO_MODE: 'false', AUTO_APPROVE_FACILITIES: 'false' } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool?.end(); });

const guard = t => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };

test('reference catalog: 100 tests, RJ-01..RJ-10, 8 facilities, no forbidden strings', async () => {
  assert.equal(catalog.catalogVersion, '2026.12-r1');
  assert.equal(catalog.tests.length, 100);
  assert.equal(catalog.rejectionReasons.length, 10);
  assert.equal(catalog.facilities.length, 8);
  assert.deepEqual(catalog.rejectionReasons.map(r => r.code).sort(), Array.from({ length: 10 }, (_, i) => `RJ-${String(i + 1).padStart(2, '0')}`));
  const raw = await readFile(CATALOG_PATH, 'utf8');
  assert.ok(!/HIPAA/i.test(raw), 'catalog must not contain HIPAA');
  assert.ok(!/GDPR/i.test(raw), 'catalog must not contain GDPR');
  assert.ok(!/TraceSpecimen/i.test(raw), 'catalog must not contain TraceSpecimen');
  const ids = new Set(catalog.tests.map(t => t.test_id));
  for (const id of Object.values(catalog.legacyAliases)) assert.ok(ids.has(id), id);
});

test('legacy test names resolve and preserve existing MIN_VOLUME_ML defaults', () => {
  for (const legacy of Object.keys(D.MIN_VOLUME_ML)) {
    const rule = D.lookupTestRule(legacy);
    assert.ok(rule, `${legacy} must resolve in the catalog`);
    assert.equal(D.minVolumeFor(legacy), D.MIN_VOLUME_ML[legacy], legacy);
  }
  assert.equal(D.lookupTestRule('T1-HEM-001')?.test_name, 'Complete Blood Count with Differential');
});

test('real transport traps: blood culture/CSF refrigeration, DBS ambient, paediatric CBC, frozen PPP', () => {
  const blood = D.tempWindowFor('Blood Culture and Sensitivity');
  assert.equal(blood.doNotRefrigerate, true);
  assert.equal(blood.allowColdBox, false);
  assert.equal(D.tempWindowFor('CSF Routine and Bacterial Culture').doNotRefrigerate, true);

  const dbs = D.tempWindowFor('HIV-1 Early Infant Diagnosis (DBS)');
  assert.equal(dbs.minC, 22);
  assert.equal(dbs.maxC, 37);
  assert.equal(dbs.allowRoomTemp, true);
  assert.equal(dbs.allowColdBox, false);

  const adult = D.minVolumeFor('Complete Blood Count with Differential');
  const child = D.minVolumeFor('Complete Blood Count with Differential', 9);
  assert.ok(child < adult, `paediatric ${child} < adult ${adult}`);

  const ppt = D.tempWindowFor('Prothrombin Time and INR');
  assert.equal(ppt.maxC, -20);
  assert.equal(ppt.allowColdBox, false);

  const spec = { testType: 'Blood Culture and Sensitivity', status: 'COLLECTED' };
  const verdict = D.assessSpecimenHandling(spec, 4, 2);
  assert.equal(verdict.ok, false);
  assert.ok(verdict.flags.some(f => f.code === 'DO_NOT_REFRIGERATE'));
  assert.ok(verdict.flags.some(f => f.code === 'TEMP_OUT_OF_RANGE'));
  assert.equal(spec.status, 'COLLECTED', 'assessment must never auto-reject');
});

test('collectSpecimen blocks cold-packed Blood Culture and honours paediatric CBC minimum', () => {
  const base = {
    patCode: 'PAT-3001', testType: 'Blood Culture and Sensitivity', phc: 'Rampur PHC',
    packTemp: '4', sealIntact: true, coldPackOk: true, volumeMl: 20,
  };
  assert.throws(
    () => D.collectSpecimen(D.emptyState(), base, D.ROLES.collector.actor, 'collector'),
    /must not be refrigerated|cold-packed/i,
  );

  const cbc = {
    patCode: 'PAT-3002', testType: 'Complete Blood Count with Differential', phc: 'Rampur PHC',
    packTemp: '4', sealIntact: true, coldPackOk: true, volumeMl: 0.3,
  };
  assert.throws(
    () => D.collectSpecimen(D.emptyState(), cbc, D.ROLES.collector.actor, 'collector'),
    /Inadequate volume/i,
    'adult minimum is higher than 0.3 mL',
  );
  const child = D.collectSpecimen(D.emptyState(), { ...cbc, patientAgeYears: 9 }, D.ROLES.collector.actor, 'collector');
  assert.equal(child.specimen.testType, 'Complete Blood Count with Differential');
  assert.equal(child.specimen.volumeMl, 0.3);
});

const REGISTER_INPUT = {
  phc: 'Rampur PHC', packTemp: '4', sealIntact: true, coldPackOk: true,
};
function receivedSpecimen(testType, packTemp, volumeMl, patCode) {
  let out = D.collectSpecimen(D.emptyState(), { ...REGISTER_INPUT, testType, packTemp, volumeMl, patCode },
    D.ROLES.collector.actor, 'collector');
  const id = out.specimen.id;
  const first = D.generateOtp(out.state, id, D.ROLES.collector.actor, 'collector');
  out = D.acceptHandoff(first.state, id, first.otp, D.ROLES.courier.actor, 'courier');
  const second = D.generateOtp(out, id, D.ROLES.courier.actor, 'courier');
  out = D.acceptHandoff(second.state, id, second.otp, D.ROLES.labtech.actor, 'labtech');
  return { state: out, id };
}

test('recordTemp uses the per-test window: 4°C passes CBC and flags Blood Culture', () => {
  const cbc = D.collectSpecimen(D.emptyState(), {
    ...REGISTER_INPUT, testType: 'Complete Blood Count with Differential', volumeMl: 5, patCode: 'PAT-3005',
  }, D.ROLES.collector.actor, 'collector');
  const cbcAfter = D.recordTemp(cbc.state, cbc.specimen.id, 4, D.ROLES.courier.actor, 'courier');
  const cbcSpec = cbcAfter.specimens.find(s => s.id === cbc.specimen.id);
  assert.equal(cbcSpec.excursion, false, '4°C is inside the CBC 2–8°C window');
  assert.equal(cbcAfter.ledger[cbcAfter.ledger.length - 1].type, 'TEMP_OK');
  assert.match(cbcAfter.ledger[cbcAfter.ledger.length - 1].payload, /2–8°C/);

  const blood = D.collectSpecimen(D.emptyState(), {
    ...REGISTER_INPUT, testType: 'Blood Culture and Sensitivity', packTemp: '22', volumeMl: 20, patCode: 'PAT-3006',
  }, D.ROLES.collector.actor, 'collector');
  const bloodAfter = D.recordTemp(blood.state, blood.specimen.id, 4, D.ROLES.courier.actor, 'courier');
  const bloodSpec = bloodAfter.specimens.find(s => s.id === blood.specimen.id);
  assert.equal(bloodSpec.excursion, true, 'cold-packed blood culture must flag');
  assert.equal(bloodAfter.ledger[bloodAfter.ledger.length - 1].type, 'TEMP_EXCURSION');
  assert.match(bloodAfter.ledger[bloodAfter.ledger.length - 1].payload, /do not refrigerate/i);
});

test('structured RJ-01 rejection with BMW bag persists and keeps the terminal lock', () => {
  const { state, id } = receivedSpecimen('Complete Blood Count with Differential', '4', 5, 'PAT-3007');
  const rejected = D.qcReject(state, id, 'RJ-01', D.ROLES.labtech.actor, 'labtech', 'BMW-BAG-2026-0042');
  const spec = rejected.specimens.find(s => s.id === id);
  assert.equal(spec.status, 'REJECTED');
  assert.equal(spec.qc.code, 'RJ-01');
  assert.equal(spec.qc.reason, 'Haemolysed');
  assert.equal(spec.qc.bmwBagRef, 'BMW-BAG-2026-0042');
  const event = rejected.ledger[rejected.ledger.length - 1];
  assert.equal(event.type, 'QC_REJECTED');
  assert.match(event.payload, /RJ-01/);
  assert.match(event.payload, /BMW-BAG-2026-0042/);
  assert.throws(() => D.enterResult(rejected, id, 'Hb 12 g/dL', D.ROLES.labtech.actor, 'labtech'), /REJECTED/);
  assert.throws(() => D.authorise(rejected, id, D.ROLES.pathologist.actor, 'pathologist'), /rejected|REJECTED|locks|terminal/i);
  // Legacy free-text labels still resolve to the structured taxonomy.
  const legacy = D.qcReject(state, id, 'Haemolysed sample', D.ROLES.labtech.actor, 'labtech');
  assert.equal(legacy.specimens.find(s => s.id === id).qc.code, 'RJ-01');
});

test('public /api/catalog and /api/facilities endpoints return seeded reference data', async (t) => {
  if (!guard(t)) return;
  const cat = await fetch(`${base}/api/catalog`);
  assert.equal(cat.status, 200);
  const catBody = await cat.json();
  assert.equal(catBody.catalogVersion, '2026.12-r1');
  assert.equal(catBody.tests.length, 100);
  assert.equal(catBody.rejectionReasons.length, 10);

  const fac = await fetch(`${base}/api/facilities`);
  assert.equal(fac.status, 200);
  const facBody = await fac.json();
  assert.equal(facBody.facilities.length, 8);
  assert.ok(facBody.facilities.some(f => f.facility_id === 'FAC-PHC-01'));
  for (const f of facBody.facilities) {
    assert.equal(f.facility_code, f.facility_id);
    assert.equal(f.phone, undefined, 'public facility directory must not leak staff PII');
  }

  const dbCounts = (await pool.query(
    'SELECT (SELECT count(*)::int FROM test_catalog) AS tests, (SELECT count(*)::int FROM rejection_reasons) AS reasons, (SELECT count(*)::int FROM facilities) AS facilities')).rows[0];
  assert.deepEqual(dbCounts, { tests: 100, reasons: 10, facilities: 8 });
  const migration = (await pool.query("SELECT 1 FROM schema_migrations WHERE version='008_reference_catalog'")).rowCount;
  assert.equal(migration, 1);
});

test('CR-06: sensitivity classes, Access Matrix masking, and HIV/STI specific consent gate', () => {
  assert.equal(D.sensitiveCategoryFor('HIV-1/2 Antigen-Antibody Screen / NAAT'), 'HIV');
  assert.equal(D.sensitiveCategoryFor('HIV Rapid Antibody Test'), 'HIV');
  assert.equal(D.sensitiveCategoryFor('Syphilis Screen (RPR / VDRL)'), 'STI');
  assert.equal(D.sensitiveCategoryFor('Sputum AFB Smear Microscopy'), 'TB');
  assert.equal(D.sensitiveCategoryFor('Complete Blood Count'), null);
  assert.equal(D.sensitiveCategoryFor('T1-HEM-001'), null);

  assert.equal(D.visibleTestLabel({ testType: 'Complete Blood Count' }, 'courier'), 'Sealed Specimen Package');
  assert.equal(D.visibleTestLabel({ testType: 'HIV Rapid Antibody Test' }, 'COURIER'), 'Sealed Specimen Package');
  assert.equal(D.visibleTestLabel({ testType: 'HIV Rapid Antibody Test' }, 'auditor'), 'Protected Test Category (HIV/AIDS Act)');
  assert.equal(D.visibleTestLabel({ testType: 'Sputum AFB Smear Microscopy' }, 'DISTRICT_ADMIN'), 'Protected Test Category (HIV/AIDS Act)');
  assert.equal(D.visibleTestLabel({ testType: 'Complete Blood Count' }, 'auditor'), 'Complete Blood Count');
  assert.equal(D.visibleTestLabel({ testType: 'HIV Rapid Antibody Test' }, 'labtech'), 'HIV Rapid Antibody Test');

  assert.equal(D.canViewResultValue('collector'), false);
  assert.equal(D.canViewResultValue('PHC_STAFF'), false);
  assert.equal(D.canViewResultValue('courier'), false);
  assert.equal(D.canViewResultValue('auditor'), false);
  for (const role of ['labtech', 'pathologist', 'supervisor', 'LAB_TECH', 'PATHOLOGIST', 'SUPERVISOR_MO']) {
    assert.equal(D.canViewResultValue(role), true, role);
  }

  const hivInput = {
    patCode: 'PAT-3101', testType: 'HIV-1/2 Antigen-Antibody Screen / NAAT', phc: 'Rampur PHC',
    packTemp: '4', sealIntact: true, coldPackOk: true, volumeMl: 10,
  };
  assert.throws(
    () => D.createSpecimen(D.emptyState(), hivInput, D.ROLES.collector.actor, 'collector'),
    /HIV\/AIDS Act 2017 specific informed consent/i,
  );
  const made = D.createSpecimen(D.emptyState(), { ...hivInput, hivConsent: true }, D.ROLES.collector.actor, 'collector');
  assert.equal(made.specimen.hivConsent, true);
  assert.equal(made.specimen.sensitiveCategory, 'HIV');
  const collected = made.state.ledger.find(e => e.type === 'COLLECTED');
  assert.match(collected.payload, /HIV\/AIDS Act 2017 specific informed consent recorded/);
  assert.ok(!collected.payload.includes('Aarav'), 'label payload must never carry the patient name');
});
