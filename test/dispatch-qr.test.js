// Stage 5 — v:2 dispatch / batch packet QR and receiver verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import {
  qrPayloadFor, assessQrPayload, dispatchQrPayloadFor, verifyDispatchQr, assessDispatchScan, qrMatrix,
} from '../src/lib/codes.js';
import jsQR from 'jsqr';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const DISPATCH_TS = new Date(NOW - 3 * 3600e3).toISOString();

function packet(overrides = {}) {
  return dispatchQrPayloadFor({
    pkgId: 'PKG-0042',
    ids: ['BC-00410', 'BC-00411'],
    stage: 1,
    dispatcher: 'Asha Verma',
    fromFacility: 'Rampur PHC',
    toLab: 'District Lab',
    expectedCourier: 'Ravi Kumar',
    dispatchTs: DISPATCH_TS,
    tempBand: '2–8°C',
    prevHash: 'abcdef0123456789ffff',
    ...overrides,
  });
}

test('v:2 dispatch packet carries metadata, multiple tube ids, and zero patient/test detail', () => {
  const p = JSON.parse(packet());
  assert.equal(p.v, 2);
  assert.equal(p.pkg, 'PKG-0042');
  assert.deepEqual(p.ids, ['BC-00410', 'BC-00411']);
  assert.equal(p.st, 1);
  assert.equal(p.dsp, 'Asha Verma');
  assert.equal(p.from, 'Rampur PHC');
  assert.equal(p.to, 'District Lab');
  assert.equal(p.cur, 'Ravi Kumar');
  assert.equal(p.dt, DISPATCH_TS);
  assert.equal(p.tmp, '2-8C');
  assert.equal(p.prev, 'abcdef0123456789');
  assert.match(p.sig, /^[0-9a-f]{16}$/);

  const raw = JSON.stringify(p);
  for (const forbidden of ['PAT-', 'Sunita', 'Complete Blood Count', 'HIV', 'Malaria', 'TB', 'Aarav']) {
    assert.ok(!raw.includes(forbidden), `packet must not contain ${forbidden}`);
  }
});

test('v:2 receiver verification: 3h transit, destination, tube, stage, and signature tamper checks', () => {
  const raw = packet();
  const ok = assessDispatchScan(raw, { myFacility: 'District Lab', myRole: 'labtech', scannedTubeId: 'BC-00411', nowMs: NOW });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.verdict, 'ok');
  assert.equal(ok.version, 2);
  assert.equal(ok.receivedAt, new Date(NOW).toISOString());
  assert.ok(Math.abs(ok.elapsedHours - 3) < 0.01, `elapsedHours=${ok.elapsedHours}`);
  assert.equal(ok.payload.pkg, 'PKG-0042');

  const wrongDest = assessDispatchScan(raw, { myFacility: 'Mission Hospital Lab', myRole: 'labtech', nowMs: NOW });
  assert.equal(wrongDest.ok, false);
  assert.equal(wrongDest.verdict, 'wrong-destination');
  assert.match(wrongDest.reason, /addressed to District Lab, not Mission Hospital Lab/);

  const wrongTube = assessDispatchScan(raw, { myFacility: 'District Lab', myRole: 'labtech', scannedTubeId: 'BC-00999', nowMs: NOW });
  assert.equal(wrongTube.ok, false);
  assert.equal(wrongTube.verdict, 'wrong-tube');
  assert.match(wrongTube.reason, /BC-00999 is not listed in packet PKG-0042/);

  const wrongStage = assessDispatchScan(raw, { expectedStage: 2, nowMs: NOW });
  assert.equal(wrongStage.ok, false);
  assert.equal(wrongStage.verdict, 'wrong-stage');

  const tampered = JSON.parse(raw);
  tampered.dsp = 'Mallory';
  assert.equal(assessDispatchScan(JSON.stringify(tampered), { nowMs: NOW }).verdict, 'bad-signature');
  assert.equal(verifyDispatchQr(JSON.stringify(tampered)).ok, false);

  // A packet remains valid after the 90-second v:1 TOTP window (three hours here).
  assert.equal(verifyDispatchQr(raw).ok, true);
});

test('v:1 handoff QRs still verify and assess through the legacy-compatible path', () => {
  const now = Date.now();
  const v1 = qrPayloadFor({ id: 'BC-00410', patCode: 'PAT-2214', stage: 1, counter: D.totpCounter(now), prevHash: D.GENESIS });
  const legacy = verifyDispatchQr(v1);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.version, 1);
  assert.equal(legacy.legacy, true);

  const assessed = assessQrPayload(v1, { specimenId: 'BC-00410', stage: 1, nowMs: now });
  assert.equal(assessed.ok, true);
  assert.equal(assessed.verdict, 'ok');
  assert.equal(assessQrPayload(v1, { specimenId: 'BC-00999', stage: 1, nowMs: now }).verdict, 'wrong-specimen');

  const viaDispatcher = assessDispatchScan(v1, { expectedStage: 1, scannedTubeId: 'BC-00410', nowMs: now });
  assert.equal(viaDispatcher.ok, true);
  assert.equal(viaDispatcher.version, 1);
});

test('acceptHandoff records packet id and dispatch/receive timestamps when metadata is passed', () => {
  const created = D.createSpecimen(D.emptyState(), {
    patCode: 'PAT-3201', testType: 'Complete Blood Count', phc: 'Rampur PHC',
    packTemp: '4', sealIntact: true, coldPackOk: true, volumeMl: 5,
  }, D.ROLES.collector.actor, 'collector');
  const id = created.specimen.id;
  const otp = D.generateOtp(created.state, id, D.ROLES.collector.actor, 'collector');
  const meta = {
    pkg: 'PKG-0042',
    dispatchTs: '2026-12-12T08:00:00.000Z',
    receivedAt: '2026-12-12T11:00:00.000Z',
    elapsedHours: 3,
    checkedTubes: [id],
  };
  const st = D.acceptHandoff(otp.state, id, otp.otp, D.ROLES.courier.actor, 'courier', meta);
  const ev = st.ledger.find(e => e.type === 'HANDOFF_TO_COURIER');
  assert.match(ev.payload, /packet PKG-0042/);
  assert.match(ev.payload, /dispatched 2026-12-12T08:00:00.000Z/);
  assert.match(ev.payload, /received 2026-12-12T11:00:00.000Z/);
  assert.match(ev.payload, /transit 3\.0h/);
  const spec = st.specimens.find(s => s.id === id);
  assert.equal(spec.packet.pkg, 'PKG-0042');
  assert.equal(spec.packet.elapsedHours, 3);
  assert.deepEqual(spec.packet.checkedTubes, [id]);
});

test('multi-tube bag workflow checks off every tube and detects missing / unexpected tubes', () => {
  const ids = ['BC-00410', 'BC-00411', 'BC-00412'];
  const raw = packet({ ids, pkgId: 'PKG-0300' });
  const checked = [];
  for (const id of ids) {
    const scan = assessDispatchScan(raw, { myFacility: 'District Lab', myRole: 'labtech', scannedTubeId: id, nowMs: NOW });
    assert.equal(scan.ok, true, scan.reason);
    if (!checked.includes(id)) checked.push(id);
  }
  assert.deepEqual(checked, ids);
  assert.deepEqual(ids.filter(id => !checked.includes(id)), [], 'all tubes matched');

  const partial = [ids[0], ids[2]];
  const missing = ids.filter(id => !partial.includes(id));
  assert.deepEqual(missing, ['BC-00411'], 'missing tube surfaced for warning/acknowledgement');

  const unexpected = assessDispatchScan(raw, { myFacility: 'District Lab', myRole: 'labtech', scannedTubeId: 'BC-00999', nowMs: NOW });
  assert.equal(unexpected.ok, false);
  assert.equal(unexpected.verdict, 'wrong-tube');
});

test('v:2 packet QR decodes byte-exact (ASCII-safe temp band, no mangled Unicode)', () => {
  const raw = packet({ tempBand: '2–8°C · do not refrigerate' });
  assert.ok(!/[^\x20-\x7e]/.test(raw), 'packet payload must be printable ASCII before QR encoding');
  const { count, isDark } = qrMatrix(raw);
  const scale = 8, quiet = 4;
  const total = (count + quiet * 2) * scale;
  const rgba = new Uint8ClampedArray(total * total * 4);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255; rgba[i + 3] = 255; }
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (isDark(r, c)) {
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const x = (c + quiet) * scale + dx, y = (r + quiet) * scale + dy, i = (y * total + x) * 4;
      rgba[i] = rgba[i + 1] = rgba[i + 2] = 0;
    }
  }
  const hit = jsQR(rgba, total, total, { inversionAttempts: 'dontInvert' });
  assert.ok(hit?.data, 'QR must decode to a non-empty payload');
  assert.equal(hit.data, raw, 'decoded QR payload must match the signed packet exactly');
  assert.equal(assessDispatchScan(hit.data, { myFacility: 'District Lab', myRole: 'labtech', nowMs: NOW }).ok, true);
});

test('acceptHandoff infers stage from status+role after a cross-device pull', () => {
  const created = D.createSpecimen(D.emptyState(), {
    patCode: 'PAT-3301', testType: 'Complete Blood Count', phc: 'Rampur PHC',
    packTemp: '4', sealIntact: true, coldPackOk: true, volumeMl: 5,
  }, D.ROLES.collector.actor, 'collector');
  const id = created.specimen.id;
  const otp1 = D.generateOtp(created.state, id, D.ROLES.collector.actor, 'collector');
  // Simulate a receiver device that pulled only the projection (no transient stage hash).
  const pulled = {
    ...otp1.state,
    specimens: otp1.state.specimens.map(s => s.id === id ? { ...s, handoffStage: 0, pendingOtpHash: null, pendingOtpCounter: null } : s),
  };
  const received = D.acceptHandoff(pulled, id, otp1.otp, D.ROLES.courier.actor, 'courier');
  assert.equal(received.specimens.find(s => s.id === id).status, 'WITH_COURIER');

  const otp2 = D.generateOtp(received, id, D.ROLES.courier.actor, 'courier');
  const pulled2 = {
    ...otp2.state,
    specimens: otp2.state.specimens.map(s => s.id === id ? { ...s, handoffStage: 0, pendingOtpHash: null, pendingOtpCounter: null } : s),
  };
  const atLab = D.acceptHandoff(pulled2, id, otp2.otp, D.ROLES.labtech.actor, 'labtech');
  assert.equal(atLab.specimens.find(s => s.id === id).status, 'RECEIVED');
});

test('courier scan handoff requires QR + matching BC barcode, then pickup/receive cleanly', () => {
  const made = D.createSpecimen(D.emptyState(), {
    patCode: 'PAT-3401', testType: 'Complete Blood Count', phc: 'Rampur PHC',
    packTemp: '4', sealIntact: true, coldPackOk: true, volumeMl: 5,
  }, D.ROLES.collector.actor, 'collector');
  const id = made.specimen.id;
  const packet = { qrVerified: true, checkedTubes: [id], missingTubes: [], payload: { v: 2, pkg: 'PKG-3401', ids: [id], from: 'Rampur PHC', to: 'District Lab', dt: new Date().toISOString(), tmp: '2-8C' } };
  assert.throws(() => D.completeCourierScanHandoff(made.state, id, D.ROLES.courier.actor, 'courier', { ...packet, checkedTubes: [] }), /barcode match/i);

  const picked = D.completeCourierScanHandoff(made.state, id, D.ROLES.courier.actor, 'courier', packet);
  const p = picked.specimens.find(s => s.id === id);
  assert.equal(p.status, 'WITH_COURIER');
  const pickEv = picked.ledger[picked.ledger.length - 1];
  assert.equal(pickEv.type, 'HANDOFF_TO_COURIER');
  assert.equal(pickEv.payload_json.qr_verified, true);
  assert.equal(pickEv.payload_json.barcode_verified, true);
  assert.deepEqual(pickEv.payload_json.matched_tubes, [id]);

  const received = D.completeCourierScanHandoff(picked, id, D.ROLES.courier.actor, 'courier', packet, { mode: 'RECEIVED' });
  const r = received.specimens.find(s => s.id === id);
  assert.equal(r.status, 'RECEIVED');
  assert.equal(r.receivedBy, D.ROLES.courier.actor);
  const recvEv = received.ledger[received.ledger.length - 1];
  assert.equal(recvEv.type, 'RECEIVED_AT_LAB');
  assert.equal(recvEv.payload_json.qr_verified, true);
  assert.equal(recvEv.payload_json.barcode_verified, true);
  assert.deepEqual(recvEv.payload_json.matched_tubes, [id]);
  assert.throws(() => D.completeCourierScanHandoff(picked, id, D.ROLES.courier.actor, 'courier', { ...packet, missingTubes: [id] }, { mode: 'RECEIVED' }), /matched/i);

  // Remote PHC tube not yet in the courier's local state can be initialized from the QR.
  const remote = D.completeCourierScanHandoff({ ...D.emptyState(), online: false }, 'BC-09999', D.ROLES.courier.actor, 'courier',
    { ...packet, checkedTubes: ['BC-09999'], payload: { ...packet.payload, ids: ['BC-09999'] } });
  assert.equal(remote.specimens.find(s => s.id === 'BC-09999').status, 'WITH_COURIER');
});
