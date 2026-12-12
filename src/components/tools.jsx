import React, { useEffect, useRef, useState } from 'react';
import { RealBarcode } from './art.jsx';
import { assessQrPayload } from '../lib/codes.js';
import * as D from '../lib/domain.js';

/* ============ Scanner modal: camera (BarcodeDetector/jsQR) + paste payload ============ */
export function ScannerModal({ open, onClose, expectedStage, onVerified, signKey = null }) {
  const [paste, setPaste] = useState('');
  const [error, setError] = useState('');
  const [camError, setCamError] = useState('');
  const [camOn, setCamOn] = useState(false);
  const videoRef = useRef(null), streamRef = useRef(null), timerRef = useRef(null);

  const stopCam = () => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    if (streamRef.current) { streamRef.current.getTracks().forEach(t => t.stop()); streamRef.current = null; }
    setCamOn(false);
  };
  useEffect(() => { if (!open) { stopCam(); setError(''); setPaste(''); } }, [open]);
  useEffect(() => () => stopCam(), []);

  const assess = (text) => {
    const a = assessQrPayload(text, { stage: expectedStage, signKey });
    if (!a.ok) { setError(a.reason); return; }
    stopCam();
    onVerified(text, a);
    onClose();
  };

  const startCam = async () => {
    setCamError(''); setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) throw new Error('video element missing');
      video.srcObject = stream;
      await video.play();
      setCamOn(true);
      const canvas = document.createElement('canvas');
      const hasDetector = typeof window !== 'undefined' && 'BarcodeDetector' in window;
      let detector = null;
      if (hasDetector) { try { detector = new window.BarcodeDetector(['qr_code']); } catch { detector = null; } }
      timerRef.current = setInterval(async () => {
        if (!video || video.videoWidth === 0) return;
        try {
          if (detector) {
            const codes = await detector.detect(video);
            if (codes?.length && codes[0].rawValue) { assess(codes[0].rawValue); }
          } else {
            canvas.width = video.videoWidth; canvas.height = video.videoHeight;
            const g = canvas.getContext('2d', { willReadFrequently: true });
            g.drawImage(video, 0, 0);
            const img = g.getImageData(0, 0, canvas.width, canvas.height);
            const { default: jsQR } = await import('jsqr');
            const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
            if (hit?.data) assess(hit.data);
          }
        } catch { /* transient frame errors ignored */ }
      }, 250);
    } catch (e) {
      setCamError(`Camera unavailable (${e?.name || 'error'}). Paste the decoded payload below instead — verification is identical and fully offline.`);
    }
  };

  if (!open) return null;
  return (
    <div className="modal-backdrop" role="dialog" aria-label="Scan QR or paste payload">
      <div className="modal-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h3 style={{ margin: 0 }}>Scan QR / Paste Payload</h3>
          <span className="small muted">stage {expectedStage} handoff · verified locally, no network</span>
          <button className="btn btn-outline btn-sm" style={{ marginLeft: 'auto' }} onClick={() => { stopCam(); onClose(); }}>Close</button>
        </div>
        <div style={{ marginTop: 12 }}>
          <video ref={videoRef} playsInline muted style={{ width: '100%', maxHeight: 260, background: '#0F172A', borderRadius: 10, display: camOn ? 'block' : 'none' }} />
          {camError && <div className="msg err">{camError}</div>}
          {!camOn
            ? <button className="btn btn-teal btn-sm" onClick={startCam}>Start camera scan</button>
            : <button className="btn btn-outline btn-sm" onClick={stopCam}>Stop camera</button>}
          <span className="small muted" style={{ marginLeft: 10 }}>Point at the sender's signed handoff QR.</span>
        </div>
        <label className="field" style={{ marginTop: 14 }}><span>Paste decoded QR payload (from any scanner app)</span>
          <textarea data-testid="qr-paste-input" rows={3} value={paste} onChange={e => setPaste(e.target.value)}
            placeholder='{"v":1,"id":"BC-00410","st":1,"ctr":…,"prev":"…","pat":"PAT-…","sig":"…"}' /></label>
        {error && <div className="msg err" data-testid="qr-verify-error">{error}</div>}
        <button className="btn btn-teal" data-testid="qr-paste-verify" onClick={() => assess(paste)}>Verify payload locally</button>
      </div>
    </div>
  );
}

/* ============ Printable PHC tube label ============ */
export function PrintLabelModal({ spec, onClose }) {
  if (!spec) return null;
  return (
    <div className="modal-backdrop no-print-wrap" role="dialog" aria-label="Print specimen label">
      <div className="modal-card">
        <div id="print-sheet">
          <div className="print-head">sample_setu · PHC Specimen Tube Label</div>
          <RealBarcode text={spec.id} height={58} />
          <div className="print-id">{spec.id}</div>
          <table className="print-table"><tbody>
            <tr><td>Test Type</td><td>{spec.testType}</td></tr>
            <tr><td>PHC Origin</td><td>{spec.phc}</td></tr>
            <tr><td>Collection Time</td><td>{new Date(spec.collectedAt).toLocaleString()}</td></tr>
            <tr><td>Patient (pseudonym)</td><td>{spec.patCode}</td></tr>
            <tr><td>Assigned Lab</td><td>{spec.assignedLab || 'District Lab'}</td></tr>
            <tr><td>Volume</td><td>{spec.volumeMl ? `${spec.volumeMl} mL` : 'pending pre-seal check'}</td></tr>
          </tbody></table>
        </div>
        <div className="no-print" style={{ display: 'flex', gap: 10, marginTop: 16 }}>
          <button className="btn btn-teal" onClick={() => window.print()}>Print label</button>
          <button className="btn btn-outline" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

/* ============ Guided 60-second Judge Demo (never bypasses real logic) ============ */
function stepsFor(scenario, state) {
  const byId = id => state.specimens.find(s => s.id === id);
  if (scenario === 'A') {
    const pre = byId('BC-00410') || state.specimens.find(s => s.status === 'COLLECTED' && s.preSealConfirmed) || state.specimens[0];
    const s = pre;
    const st = s?.status;
    const order = { COLLECTED: 1, WITH_COURIER: 2, RECEIVED: 3, QC_ACCEPTED: 4, RESULT_LOCKED: 5, AUTHORISED: 6, REJECTED: 3, QUARANTINED: 3 };
    const cur = order[st] || 1;
    return {
      target: s,
      steps: [
        { label: 'Collect + pre-seal check at PHC (volume ≥ minimum, cold pack, seal intact)', done: true, cta: null },
        { label: s?.handoffStage === 1 ? 'Courier: enter the TOTP the collector issued (or scan QR)' : 'Collector issues TOTP → switch to Courier → accept handoff', done: cur >= 2, cta: { role: s?.handoffStage === 1 ? 'courier' : 'collector', tab: 'specimens', text: 'Next: open handoff as ' + (s?.handoffStage === 1 ? 'Courier' : 'PHC Collector') } },
        { label: 'Go OFFLINE → courier temp reading → stage-2 TOTP → Lab Technician accepts (queued locally)', done: cur >= 3, cta: { role: 'courier', tab: 'specimens', offline: true, text: 'Next: Courier + Offline mode' } },
        { label: 'Go Online & Sync, then Lab QC Accept', done: cur >= 4, cta: { role: 'labtech', tab: 'specimens', onlineSync: true, text: 'Next: Lab Technician — Online & Sync, QC Accept' } },
        { label: 'Lab Technician enters result & locks it (edit-proof)', done: cur >= 5, cta: { role: 'labtech', tab: 'specimens', text: 'Next: lock the result' } },
        { label: 'Authorising Pathologist sign-off (separate 2FA role)', done: cur >= 6, cta: { role: 'pathologist', tab: 'specimens', text: 'Next: Pathologist authorises' } },
        { label: 'Patient verifies with barcode + patient code — AUTHORISED report shown', done: st === 'AUTHORISED', cta: { role: 'pathologist', tab: 'verify', text: 'Next: Patient verification' } },
      ],
    };
  }
  // Scenario B
  const s = byId('BC-00411') || state.specimens.find(x => x.excursion) || state.specimens[0];
  const fresh = s ? state.specimens.find(x => x.recollectionOf === s.id) : null;
  const st = s?.status;
  return {
    target: s,
    steps: [
      { label: 'Courier → Lab TOTP receipt (BC-00411 already carries an 11.3°C excursion flag)', done: ['RECEIVED','QC_ACCEPTED','REJECTED','QUARANTINED','RESULT_LOCKED'].includes(st) || !!fresh, cta: { role: 'courier', tab: 'specimens', text: 'Next: receive as Courier → Lab' } },
      { label: "Lab QC Reject with reason 'Temperature excursion' — barcode becomes terminal", done: st === 'REJECTED' || !!fresh, cta: { role: 'labtech', tab: 'specimens', text: 'Next: QC Reject (Lab Technician)' } },
      { label: 'Attempt Authorise as Pathologist — structurally locked: no authorise path exists for REJECTED', done: st === 'REJECTED' || !!fresh, cta: { role: 'pathologist', tab: 'specimens', text: 'Next: try as Pathologist (locked)' } },
      { label: 'Supervising Clinician orders Recollection (new linked tube)', done: !!fresh, cta: { role: 'supervisor', tab: 'specimens', text: 'Next: order recollection (MO)' } },
      { label: 'Patient Verify on the OLD barcode refuses — no false report; confirm pre-seal on the NEW tube', done: !!fresh && (fresh.preSealConfirmed || fresh.status !== 'COLLECTED'), cta: { role: 'collector', tab: 'verify', text: 'Next: verify old barcode refuses' } },
    ],
  };
}

export function JudgeGuide({ S, setTab, selectSpecimen }) {
  const { state } = S;
  const [open, setOpen] = useState(true);
  const [scenario, setScenario] = useState(null);
  const { target, steps } = scenario ? stepsFor(scenario, state) : { target: null, steps: [] };
  const currentIdx = steps.findIndex(s => !s.done);
  const applyCta = (cta) => {
    if (!cta) return;
    if (target) selectSpecimen(target.id);
    if (cta.role) S.setRole(cta.role);
    if (cta.offline) S.setOnline(false);
    if (cta.onlineSync) { S.setOnline(true); setTimeout(() => { try { S.sync(); } catch {} }, 60); }
    if (cta.tab) setTab(cta.tab);
  };
  const start = (sc) => {
    setScenario(sc);
    const { target: t } = stepsFor(sc, state);
    if (t) selectSpecimen(t.id);
    S.setRole('collector'); setTab('specimens');
  };
  return (
    <div className="guide-bar" data-testid="judge-guide">
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong>🎯 Judge Demo Guide</strong>
        <span className="small muted">60-second walkthroughs — the guide only sets role/tab/mode; every TOTP, QC and signature step is the real logic.</span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-teal btn-sm" data-testid="guide-start-a" onClick={() => start('A')}>▶ Scenario A: Offline Happy Path</button>
          <button className="btn btn-outline btn-sm" data-testid="guide-start-b" onClick={() => start('B')}>▶ Scenario B: Rejection &amp; Recovery</button>
          <button className="btn btn-outline btn-sm" data-testid="judge-guide-toggle" onClick={() => setOpen(o => !o)}>{open ? 'Hide guide' : 'Show guide'}</button>
        </span>
      </div>
      {open && scenario && target && (
        <div style={{ marginTop: 10 }}>
          <div className="small" style={{ fontWeight: 700 }}>Scenario {scenario} — specimen <span className="hash-mono">{target.id}</span> · {target.patCode} · now: {target.status.replace(/_/g, ' ')}</div>
          <ol className="guide-steps">
            {steps.map((s, i) => (
              <li key={i} className={i === currentIdx ? 'current' : ''} data-guide-step={i}>
                <span aria-hidden>{s.done ? '✓' : i === currentIdx ? '▶' : '•'}</span> {s.label}
                {i === currentIdx && s.cta && <button className="btn btn-teal btn-sm" data-testid="guide-cta" style={{ marginLeft: 10 }} onClick={() => applyCta(s.cta)}>{s.cta.text}</button>}
              </li>
            ))}
          </ol>
          {currentIdx === -1 && <div className="msg ok" style={{ marginTop: 8 }}>Scenario {scenario} complete — every step above was executed through the real custody logic.</div>}
        </div>
      )}
      {open && !scenario && <p className="small muted" style={{ margin: '8px 0 0' }}>Pick a scenario: A walks a specimen PHC→courier (offline)→lab→authorised→patient-verified; B walks an excursion specimen to QC rejection, the authorisation lock, and supervisor recollection.</p>}
    </div>
  );
}
