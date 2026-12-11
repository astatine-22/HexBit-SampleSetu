import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex, asciiBytes, hmacSha256Bytes } from '../src/lib/sha256.js';
import * as D from '../src/lib/domain.js';

test('SHA-256 known vectors', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('seed chain verifies and stories are as seeded', () => {
  const s = D.seedState();
  assert.equal(D.verifyChain(s.ledger).ok, true);
  const byId = id => s.specimens.find(x => x.id === id);
  assert.equal(byId('BC-00408').status, 'AUTHORISED');      // full journey
  assert.equal(byId('BC-00409').status, 'WITH_COURIER');
  assert.equal(byId('BC-00410').status, 'COLLECTED');
  assert.equal(byId('BC-00411').excursion, true);            // 11.3°C flag
});

test('OTP handoff: wrong code refused+logged, right code transfers, role gate holds', () => {
  let s = D.seedState();
  const { state: s1, otp } = D.generateOtp(s, 'BC-00410', D.ROLES.collector.actor, 'collector');
  assert.throws(() => D.acceptHandoff(s1, 'BC-00410', '000000', D.ROLES.courier.actor, 'courier'), /does not match/);
  const s2 = D.acceptHandoff(s1, 'BC-00410', otp, D.ROLES.courier.actor, 'courier');
  assert.equal(s2.specimens.find(x => x.id === 'BC-00410').status, 'WITH_COURIER');
  assert.equal(D.verifyChain(s2.ledger).ok, true);
  // labtech cannot accept stage-1 handoff
  const { state: s3, otp: otp3 } = D.generateOtp(D.seedState(), 'BC-00410', D.ROLES.collector.actor, 'collector');
  assert.throws(() => D.acceptHandoff(s3, 'BC-00410', otp3, D.ROLES.labtech.actor, 'labtech'), /requires role/);
});

test('ghost report impossible: only pathologist authorises, excursion blocks', () => {
  const s = D.seedState();
  assert.throws(() => D.authorise(s, 'BC-00408', D.ROLES.labtech.actor, 'labtech')); // already authorised, and wrong role
  // excursion specimen can never be authorised even after receipt+result
  let st = s;
  let o = D.generateOtp(st, 'BC-00411', D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, 'BC-00411', o.otp, D.ROLES.labtech.actor, 'labtech');
  st = D.qcAccept(st, 'BC-00411', D.ROLES.labtech.actor, 'labtech');
  st = D.enterResult(st, 'BC-00411', 'Creatinine 1.1 mg/dL', D.ROLES.labtech.actor, 'labtech');
  assert.throws(() => D.authorise(st, 'BC-00411', D.ROLES.pathologist.actor, 'pathologist'), /excursion/);
});

test('tamper simulation breaks chain at the edited event', () => {
  const s = D.simulateTamper(D.seedState());
  const v = D.verifyChain(s.ledger);
  assert.equal(v.ok, false);
  assert.ok(v.atSeq >= 1);
});

test('patient lookup only releases authorised reports', () => {
  const s = D.seedState();
  assert.equal(D.patientLookup(s, 'BC-00408', 'PAT-2214').authorised, true);
  assert.equal(D.patientLookup(s, 'BC-00409', 'PAT-1987').authorised, false);
  assert.equal(D.patientLookup(s, 'BC-00408', 'WRONG').found, false);
  assert.equal(D.patientLookup(s, 'BC-99999', 'PAT-2214').found, false);
});

test('offline events queue as pending and syncNow flushes them', () => {
  let s = { ...D.seedState(), online: false };
  const before = s.ledger.filter(e => e.sync === 'pending').length;
  s = D.recordTemp(s, 'BC-00409', 5.5, D.ROLES.courier.actor, 'courier');
  assert.equal(s.ledger[s.ledger.length-1].sync, 'pending');
  const { state: s2, synced } = D.syncNow({ ...s, online: true });
  assert.ok(synced >= 1);
  assert.equal(s2.ledger.filter(e => e.sync === 'pending').length, 0);
  assert.ok(before >= 0);
});

test('HMAC-SHA256 known vector + TOTP window/expiry semantics', () => {
  // Well-known HMAC-SHA256 vector (our TOTP is the RFC 6238 SHA-256 variant,
  // unlike RFC 4226's SHA-1 HOTP — hence different numeric codes).
  const h = hmacSha256Bytes('key', 'The quick brown fox jumps over the lazy dog');
  assert.equal(Array.from(h, b => b.toString(16).padStart(2,'0')).join(''),
    'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  const secret = asciiBytes('12345678901234567890');
  assert.match(D.hotpCode(secret, 0), /^\d{6}$/);
  assert.notEqual(D.hotpCode(secret, 0), D.hotpCode(secret, 1));
  const now = Date.now();
  const code = D.totpCode(D.handoffSecretBytes('BC-00410', 1), now);
  assert.equal(D.verifyTotp('BC-00410', 1, code, now), 'ok');
  assert.equal(D.verifyTotp('BC-00410', 1, code, now + 30000), 'ok'); // +1 window tolerance (clock drift)
  assert.equal(D.verifyTotp('BC-00410', 1, code, now + 4 * 30000), 'expired');
  assert.equal(D.verifyTotp('BC-00410', 1, '000000', now), 'wrong');
  assert.equal(D.verifyTotp('BC-00410', 2, code, now), 'wrong'); // stage-bound secret
});

test('pre-seal checks: inadequate volume and missing cold pack block registration', () => {
  const s = D.seedState();
  const base = { patCode:'PAT-3001', testType:'Complete Blood Count', phc:'Rampur PHC', packTemp:'4.0', sealIntact:true, coldPackOk:true, volumeMl:5 };
  assert.throws(() => D.createSpecimen(s, { ...base, volumeMl:1 }, D.ROLES.collector.actor, 'collector'), /Inadequate volume/);
  assert.throws(() => D.createSpecimen(s, { ...base, coldPackOk:false }, D.ROLES.collector.actor, 'collector'), /cold pack/);
  assert.equal(D.createSpecimen(s, base, D.ROLES.collector.actor, 'collector').specimen.id, 'BC-00412');
});

test('QC reject is terminal: blocks result+authorisation and patient release states it plainly', () => {
  let st = D.seedState();
  let o = D.generateOtp(st, 'BC-00409', D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, 'BC-00409', o.otp, D.ROLES.labtech.actor, 'labtech');
  assert.throws(() => D.enterResult(st, 'BC-00409', 'x', D.ROLES.labtech.actor, 'labtech'), /QC acceptance/);
  st = D.qcReject(st, 'BC-00409', 'Haemolysed sample', D.ROLES.labtech.actor, 'labtech');
  assert.throws(() => D.enterResult(st, 'BC-00409', 'x', D.ROLES.labtech.actor, 'labtech'), /REJECTED/);
  assert.throws(() => D.authorise(st, 'BC-00409', D.ROLES.pathologist.actor, 'pathologist'));
  const pv = D.patientLookup(st, 'BC-00409', 'PAT-1987');
  assert.equal(pv.authorised, false); assert.match(pv.reason, /REJECTED at lab QC/);
  const m = D.metrics(st);
  assert.equal(m.byReason['Haemolysed sample'], 1);
});

test('supervisor recollection: new linked tube, pre-seal gate, then normal journey resumes', () => {
  let st = D.seedState();
  const { state: st2, specimen: fresh, supersededId } = D.orderRecollection(st, 'BC-00411', D.ROLES.supervisor.actor, 'supervisor');
  assert.equal(supersededId, 'BC-00411');
  assert.equal(fresh.recollectionOf, 'BC-00411');
  assert.equal(fresh.preSealConfirmed, false);
  assert.equal(st2.specimens.find(x => x.id === 'BC-00411').status, 'QUARANTINED');
  assert.throws(() => D.generateOtp(st2, fresh.id, D.ROLES.collector.actor, 'collector'), /[Pp]re-seal/);
  assert.throws(() => D.confirmPreSeal(st2, fresh.id, 1, D.ROLES.collector.actor, 'collector'), /below/);
  const st3 = D.confirmPreSeal(st2, fresh.id, 6, D.ROLES.collector.actor, 'collector');
  const o = D.generateOtp(st3, fresh.id, D.ROLES.collector.actor, 'collector');
  assert.equal(D.acceptHandoff(o.state, fresh.id, o.otp, D.ROLES.courier.actor, 'courier').specimens[0].status, 'WITH_COURIER');
  assert.equal(D.verifyChain(o.state.ledger).ok, true);
  // ordinary (healthy) specimen cannot be recollected
  assert.throws(() => D.orderRecollection(D.seedState(), 'BC-00409', D.ROLES.supervisor.actor, 'supervisor'));
});

test('supervisor reassignment changes lab/courier; terminal specimens refuse', () => {
  let st = D.seedState();
  st = D.reassign(st, 'BC-00410', { toLab:'Medical College Lab' }, D.ROLES.supervisor.actor, 'supervisor');
  assert.equal(st.specimens.find(x => x.id === 'BC-00410').assignedLab, 'Medical College Lab');
  assert.throws(() => D.reassign(st, 'BC-00408', { toLab:'District Lab' }, D.ROLES.supervisor.actor, 'supervisor'), /cannot be reassigned/);
});

test('duplicate sync packet breaks verify until reconcile drops it by hash', () => {
  const dup = D.simulateDuplicate(D.seedState());
  assert.equal(D.verifyChain(dup.ledger).ok, false);
  const { state: fixed, removed } = D.reconcile(dup);
  assert.equal(removed, 1);
  assert.equal(D.verifyChain(fixed.ledger).ok, true);
});

test('metrics: seeded stuck specimen and SLA are surfaced (Failure 2 visibility)', () => {
  const m = D.metrics(D.seedState());
  assert.ok(m.stuck.some(x => x.specimen.id === 'BC-00409'), 'BC-00409 dispatched-not-acknowledged must be stuck');
  assert.equal(m.slaPct, 100); // BC-00408 ~4h transit
  assert.ok(m.avgTransitH < 24);
  assert.ok(Array.isArray(D.clockSkewReport(D.seedState().ledger)));
});

test('courier delay report requires in-transit status and coded reason', () => {
  let st = D.seedState();
  st = D.reportDelay(st, 'BC-00409', { reason:'Vehicle breakdown', landmark:'Kusumpur bridge' }, D.ROLES.courier.actor, 'courier');
  assert.equal(st.specimens.find(x => x.id === 'BC-00409').delays.length, 1);
  assert.throws(() => D.reportDelay(st, 'BC-00410', { reason:'Vehicle breakdown' }, D.ROLES.courier.actor, 'courier'));
});

/* ----- Stage 3: real Code128-B + dynamic signed QR payload ----- */
const { code128bEncode, qrPayloadFor, verifyQrPayload, qrMatrix, CODE128_B_PATTERNS } = await import('../src/lib/codes.js');

test('Code128-B encodes BC-00412 with correct start, checksum, width and rects', () => {
  const enc = code128bEncode('BC-00412');
  // Independent expectation: subset-B values are charCode-32; checksum = (104 + Σ v·pos) mod 103
  const vals = [...'BC-00412'].map(c => c.charCodeAt(0) - 32);
  const expectChecksum = (104 + vals.reduce((a, v, i) => a + v * (i + 1), 0)) % 103;
  assert.equal(enc.start, 104);
  assert.deepEqual(enc.values, vals);
  assert.equal(enc.checksum, expectChecksum);
  assert.equal(enc.symbols.length, 1 + vals.length + 1 + 1); // start + data + checksum + stop
  assert.ok(enc.bits.startsWith(CODE128_B_PATTERNS[104]));     // Start-B pattern
  assert.ok(enc.bits.endsWith(CODE128_B_PATTERNS[106]));       // Stop pattern
  assert.equal(enc.width, (enc.symbols.length - 1) * 11 + 13); // 11 modules/symbol, 13 for stop
  const rectSum = enc.rects.reduce((a, r) => a + r.w, 0);
  const ones = [...enc.bits].filter(b => b === '1').length;
  assert.equal(rectSum, ones);
  assert.ok(enc.rects.every((r, i) => i === 0 || r.x >= enc.rects[i-1].x + enc.rects[i-1].w));
  assert.throws(() => code128bEncode('B€-1'), /printable ASCII/);
  assert.throws(() => code128bEncode(''), /printable ASCII/);
});

test('dynamic QR payload is signed, stage-bound, and tamper-evident', () => {
  const p = qrPayloadFor({ id:'BC-00412', patCode:'PAT-2214', stage:1, counter:19000000, prevHash:'abcdef0123456789rest' });
  const v = verifyQrPayload(p);
  assert.equal(v.ok, true);
  assert.equal(v.payload.id, 'BC-00412'); assert.equal(v.payload.st, 1);
  assert.equal(v.payload.ctr, 19000000); assert.equal(v.payload.prev, 'abcdef0123456789');
  const tampered = JSON.parse(p); tampered.st = 2;
  assert.equal(verifyQrPayload(JSON.stringify(tampered)).ok, false);
  const wrongId = JSON.parse(p); wrongId.id = 'BC-99999';
  assert.equal(verifyQrPayload(JSON.stringify(wrongId)).ok, false);
  assert.equal(verifyQrPayload('not json').ok, false);
  assert.notEqual(qrPayloadFor({ id:'BC-00412', patCode:'PAT-2214', stage:2, counter:19000000, prevHash:'abcdef0123456789x' }), p);
});

test('QR matrix is a real scannable matrix (finder patterns, deterministic)', () => {
  const payload = qrPayloadFor({ id:'BC-00412', patCode:'PAT-2214', stage:1, counter:19000000, prevHash:'00'.repeat(32) });
  const m = qrMatrix(payload);
  assert.ok(m.count >= 21 && (m.count - 17) % 4 === 0);
  // Finder patterns: dark corners at (0,0), (0,count-1), (count-1,0) in (row,col)→isDark(r,c)
  assert.equal(m.isDark(0, 0), true); assert.equal(m.isDark(0, m.count - 1), true); assert.equal(m.isDark(m.count - 1, 0), true);
  const again = qrMatrix(payload);
  assert.equal(again.count, m.count);
  assert.equal(again.isDark(5, 5), m.isDark(5, 5));
});

/* ----- Stage 5: adversarial hardening ----- */
const { assessQrPayload } = await import('../src/lib/codes.js');

test('QR replay: past-stage payload and expired counter are rejected locally', () => {
  const now = Date.now();
  const stage1 = D.qrPayloadFor ? null : null; // (payloads built via codes helper below)
  const p1 = (async () => {}) ;
  const payload1 = qrPayloadFor({ id:'BC-00410', patCode:'PAT-2301', stage:1, counter:D.totpCounter(now), prevHash:'ab'.repeat(32) });
  assert.equal(assessQrPayload(payload1, { stage:1, specimenId:'BC-00410', nowMs:now }).ok, true);
  // replay same QR at stage 2 acceptance
  const replay = assessQrPayload(payload1, { stage:2, specimenId:'BC-00410', nowMs:now });
  assert.equal(replay.ok, false); assert.equal(replay.verdict, 'wrong-stage');
  // expired challenge (counter 5 windows = 150s old)
  const old = qrPayloadFor({ id:'BC-00410', patCode:'PAT-2301', stage:1, counter:D.totpCounter(now) - 5, prevHash:'ab'.repeat(32) });
  const exp = assessQrPayload(old, { stage:1, nowMs:now });
  assert.equal(exp.ok, false); assert.equal(exp.verdict, 'expired-challenge');
  // wrong specimen
  const wrong = assessQrPayload(payload1, { stage:1, specimenId:'BC-99999', nowMs:now });
  assert.equal(wrong.verdict, 'wrong-specimen');
  // TOTP replay across stages: stage-1 code cannot satisfy stage-2 (stage-bound secret)
  const code1 = D.totpCode(D.handoffSecretBytes('BC-00410', 1), now);
  assert.equal(D.verifyTotp('BC-00410', 2, code1, now), 'wrong');
  void stage1; void p1;
});

test('hard locks: QUARANTINED and unverified specimens cannot be tested/authorised/released', () => {
  let st = D.seedState();
  st = D.quarantine(st, 'BC-00410', D.ROLES.supervisor.actor, 'supervisor', 'leaking tube');
  assert.throws(() => D.enterResult(st, 'BC-00410', 'x', D.ROLES.labtech.actor, 'labtech'));
  assert.throws(() => D.authorise(st, 'BC-00410', D.ROLES.pathologist.actor, 'pathologist'));
  assert.equal(D.canReleaseReport(st.specimens.find(s => s.id === 'BC-00410')), false);
  assert.equal(D.patientLookup(st, 'BC-00410', 'PAT-2301').authorised, false);
  const fresh = D.seedState();
  assert.throws(() => D.authorise(fresh, 'BC-00410', D.ROLES.pathologist.actor, 'pathologist')); // COLLECTED, never resulted
  assert.equal(D.canReleaseReport(fresh.specimens.find(s => s.id === 'BC-00410')), false);
});

test('corrupt localStorage recovery: sanitizeState reseeds garbage, preserves valid state', () => {
  for (const bad of [null, undefined, 'garbage', 42, {}, { specimens: 'x', ledger: [] },
    { specimens: [{ id: 1 }], ledger: [] }, { specimens: [], ledger: [{ hash: 5 }] },
    { specimens: [{ id: 'BC-1', status: 'NOPE', patCode: 'P', tempReadings: [] }], ledger: [] }]) {
    const s = D.sanitizeState(bad);
    assert.equal(s.specimens.length, 4, `should reseed for ${JSON.stringify(bad)?.slice(0, 40)}`);
    assert.equal(D.verifyChain(s.ledger).ok, true);
  }
  const valid = JSON.parse(JSON.stringify(D.seedState()));
  valid.ghostAttempts = 3;
  const kept = D.sanitizeState(valid);
  assert.equal(kept.specimens.length, 4); assert.equal(kept.ghostAttempts, 3);
  assert.equal(D.verifyChain(kept.ledger).ok, true);
});

test('clock skew ±hours: detection flags inversions, reconcile keeps chain order', () => {
  const ledger = [
    { seq: 1, specimenId: 'BC-1', type: 'A', actor: 'x', role: 'collector', ts: '2026-01-01T10:00:00.000Z', payload: 'p1', prevHash: D.GENESIS },
    { seq: 2, specimenId: 'BC-1', type: 'B', actor: 'x', role: 'courier', ts: '2026-01-01T07:00:00.000Z', payload: 'p2' }, // -3h skew
    { seq: 3, specimenId: 'BC-1', type: 'C', actor: 'x', role: 'labtech', ts: '2026-01-01T13:00:00.000Z', payload: 'p3' }, // +6h jump
  ];
  ledger[0].hash = D.hashEvent(ledger[0]);
  ledger[1].prevHash = ledger[0].hash; ledger[1].hash = D.hashEvent(ledger[1]);
  ledger[2].prevHash = ledger[1].hash; ledger[2].hash = D.hashEvent(ledger[2]);
  const skew = D.clockSkewReport(ledger);
  assert.equal(skew.length, 1); assert.equal(skew[0].seq, 2);
  assert.equal(D.verifyChain(ledger).ok, true); // order is by hash-chain, not timestamps
  const dup = { specimens: [], ledger: [...ledger, { ...ledger[2] }], online: true, ghostAttempts: 0, nextSeq: 412, role: 'collector' };
  const { state: fixed, removed } = D.reconcile(dup);
  assert.equal(removed, 1);
  assert.deepEqual(fixed.ledger.map(e => e.seq), [1, 2, 3]);
});

test('Scenario A e2e invariant: offline journey → sync → QC → lock → authorise → patient release', () => {
  let st = D.seedState();
  const { state: s1, specimen } = D.createSpecimen(st, { patCode:'PAT-3001', testType:'Complete Blood Count', phc:'Rampur PHC', packTemp:'4.2', sealIntact:true, coldPackOk:true, volumeMl:5 },
    D.ROLES.collector.actor, 'collector');
  st = s1; const id = specimen.id;
  st.online = false; // genuinely offline segment
  let o = D.generateOtp(st, id, D.ROLES.collector.actor, 'collector'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.courier.actor, 'courier');
  o = D.generateOtp(st, id, D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.labtech.actor, 'labtech');
  assert.ok(st.ledger.filter(e => e.sync === 'pending').length >= 3, 'offline events queued');
  st.online = true;
  const { state: synced, synced: n } = D.syncNow(st); st = synced;
  assert.ok(n >= 3); assert.equal(st.ledger.filter(e => e.sync === 'pending').length, 0);
  st = D.qcAccept(st, id, D.ROLES.labtech.actor, 'labtech');
  st = D.enterResult(st, id, 'Hb 12.4 g/dL — ok', D.ROLES.labtech.actor, 'labtech');
  st = D.authorise(st, id, D.ROLES.pathologist.actor, 'pathologist');
  assert.equal(D.verifyChain(st.ledger).ok, true);
  const pv = D.patientLookup(st, id, 'PAT-3001');
  assert.equal(pv.authorised, true); assert.match(pv.specimen.result, /Hb 12\.4/);
});

test('Scenario B e2e invariant: excursion → QC reject → lock holds → recollection → old barcode still refused', () => {
  let st = D.seedState();
  const { state: s1, specimen } = D.createSpecimen(st, { patCode:'PAT-3002', testType:'Serum Biochemistry', phc:'Belkheda PHC', packTemp:'11.3', sealIntact:true, coldPackOk:true, volumeMl:5 },
    D.ROLES.collector.actor, 'collector');
  st = s1; const id = specimen.id;
  assert.equal(specimen.excursion, true);
  let o = D.generateOtp(st, id, D.ROLES.collector.actor, 'collector'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.courier.actor, 'courier');
  o = D.generateOtp(st, id, D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.labtech.actor, 'labtech');
  st = D.qcReject(st, id, 'Temperature excursion', D.ROLES.labtech.actor, 'labtech');
  assert.throws(() => D.enterResult(st, id, 'fake result', D.ROLES.labtech.actor, 'labtech'), /REJECTED/);
  assert.throws(() => D.authorise(st, id, D.ROLES.pathologist.actor, 'pathologist'));
  assert.equal(D.patientLookup(st, id, 'PAT-3002').authorised, false);
  const { state: s2, specimen: fresh } = D.orderRecollection(st, id, D.ROLES.supervisor.actor, 'supervisor');
  st = D.confirmPreSeal(s2, fresh.id, 6, D.ROLES.collector.actor, 'collector');
  assert.equal(D.patientLookup(st, id, 'PAT-3002').authorised, false, 'old barcode never releases');
  assert.equal(D.verifyChain(st.ledger).ok, true);
  const m = D.metrics(st);
  assert.equal(m.byReason['Temperature excursion'], 1);
});
