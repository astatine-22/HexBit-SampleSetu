import React, { useEffect, useRef, useState } from 'react';
import { RealBarcode } from './art.jsx';
import { assessQrPayload } from '../lib/codes.js';
import { useI18n, useDateFmt } from '../lib/i18n.jsx';
import * as D from '../lib/domain.js';

/* ============ Scanner modal: camera (BarcodeDetector/jsQR) + paste payload ============ */
export function ScannerModal({ open, onClose, expectedStage, onVerified, signKey = null }) {
  const { t } = useI18n();
  const [paste, setPaste] = useState('');
  const [error, setError] = useState('');
  const [camError, setCamError] = useState('');
  const [camOn, setCamOn] = useState(false);
  const videoRef = useRef(null), streamRef = useRef(null), timerRef = useRef(null);

  const stopCam = () => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    if (streamRef.current) { streamRef.current.getTracks().forEach(tk => tk.stop()); streamRef.current = null; }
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
      setCamError(t('tools.scan.cameraUnavailable', { name: e?.name || t('tools.scan.errorWord') }));
    }
  };

  if (!open) return null;
  return (
    <div className="modal-backdrop" role="dialog" aria-label={t('tools.scan.aria')}>
      <div className="modal-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h3 style={{ margin: 0 }}>{t('tools.scan.title')}</h3>
          <span className="small muted">{t('tools.scan.stageNote', { stage: expectedStage })}</span>
          <button className="btn btn-outline btn-sm" style={{ marginLeft: 'auto' }} onClick={() => { stopCam(); onClose(); }}>{t('common.close')}</button>
        </div>
        <div style={{ marginTop: 12 }}>
          <video ref={videoRef} playsInline muted style={{ width: '100%', maxHeight: 260, background: '#0F172A', borderRadius: 10, display: camOn ? 'block' : 'none' }} />
          {camError && <div className="msg err">{camError}</div>}
          {!camOn
            ? <button className="btn btn-teal btn-sm" onClick={startCam}>{t('tools.scan.startCamera')}</button>
            : <button className="btn btn-outline btn-sm" onClick={stopCam}>{t('tools.scan.stopCamera')}</button>}
          <span className="small muted" style={{ marginLeft: 10 }}>{t('tools.scan.pointAtQr')}</span>
        </div>
        <label className="field" style={{ marginTop: 14 }}><span>{t('tools.scan.pasteLabel')}</span>
          <textarea data-testid="qr-paste-input" rows={3} value={paste} onChange={e => setPaste(e.target.value)}
            placeholder='{"v":1,"id":"BC-00410","st":1,"ctr":…,"prev":"…","pat":"PAT-…","sig":"…"}' /></label>
        {error && <div className="msg err" data-testid="qr-verify-error">{error}</div>}
        <button className="btn btn-teal" data-testid="qr-paste-verify" onClick={() => assess(paste)}>{t('tools.scan.verifyLocally')}</button>
      </div>
    </div>
  );
}

/* ============ Printable PHC tube label ============ */
export function PrintLabelModal({ spec, onClose }) {
  const { t, locale } = useI18n();
  if (!spec) return null;
  return (
    <div className="modal-backdrop no-print-wrap" role="dialog" aria-label={t('tools.print.aria')}>
      <div className="modal-card">
        <div id="print-sheet">
          <div className="print-head">{t('tools.print.head')}</div>
          <RealBarcode text={spec.id} height={58} />
          <div className="print-id">{spec.id}</div>
          <table className="print-table"><tbody>
            <tr><td>{t('tools.print.testType')}</td><td>{spec.testType}</td></tr>
            <tr><td>{t('tools.print.phcOrigin')}</td><td>{spec.phc}</td></tr>
            <tr><td>{t('tools.print.collectionTime')}</td><td>{new Date(spec.collectedAt).toLocaleString(locale)}</td></tr>
            <tr><td>{t('tools.print.patient')}</td><td>{spec.patCode}</td></tr>
            <tr><td>{t('tools.print.assignedLab')}</td><td>{spec.assignedLab || t('tools.print.districtLab')}</td></tr>
            <tr><td>{t('tools.print.volume')}</td><td>{spec.volumeMl ? t('tools.print.volumeMl', { volume: spec.volumeMl }) : t('tools.print.volumePending')}</td></tr>
          </tbody></table>
        </div>
        <div className="no-print" style={{ display: 'flex', gap: 10, marginTop: 16 }}>
          <button className="btn btn-teal" onClick={() => window.print()}>{t('tools.print.printLabel')}</button>
          <button className="btn btn-outline" onClick={onClose}>{t('common.close')}</button>
        </div>
      </div>
    </div>
  );
}

/* ============ Guided 60-second Judge Demo (never bypasses real logic) ============ */
function stepsFor(scenario, state, t) {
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
        { label: t('tools.guide.a1'), done: true, cta: null },
        { label: s?.handoffStage === 1 ? t('tools.guide.a2courier') : t('tools.guide.a2collector'), done: cur >= 2, cta: { role: s?.handoffStage === 1 ? 'courier' : 'collector', tab: 'specimens', text: s?.handoffStage === 1 ? t('tools.guide.a2ctaCourier') : t('tools.guide.a2ctaCollector') } },
        { label: t('tools.guide.a3'), done: cur >= 3, cta: { role: 'courier', tab: 'specimens', offline: true, text: t('tools.guide.a3cta') } },
        { label: t('tools.guide.a4'), done: cur >= 4, cta: { role: 'labtech', tab: 'specimens', onlineSync: true, text: t('tools.guide.a4cta') } },
        { label: t('tools.guide.a5'), done: cur >= 5, cta: { role: 'labtech', tab: 'specimens', text: t('tools.guide.a5cta') } },
        { label: t('tools.guide.a6'), done: cur >= 6, cta: { role: 'pathologist', tab: 'specimens', text: t('tools.guide.a6cta') } },
        { label: t('tools.guide.a7'), done: st === 'AUTHORISED', cta: { role: 'pathologist', tab: 'verify', text: t('tools.guide.a7cta') } },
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
      { label: t('tools.guide.b1'), done: ['RECEIVED','QC_ACCEPTED','REJECTED','QUARANTINED','RESULT_LOCKED'].includes(st) || !!fresh, cta: { role: 'courier', tab: 'specimens', text: t('tools.guide.b1cta') } },
      { label: t('tools.guide.b2'), done: st === 'REJECTED' || !!fresh, cta: { role: 'labtech', tab: 'specimens', text: t('tools.guide.b2cta') } },
      { label: t('tools.guide.b3'), done: st === 'REJECTED' || !!fresh, cta: { role: 'pathologist', tab: 'specimens', text: t('tools.guide.b3cta') } },
      { label: t('tools.guide.b4'), done: !!fresh, cta: { role: 'supervisor', tab: 'specimens', text: t('tools.guide.b4cta') } },
      { label: t('tools.guide.b5'), done: !!fresh && (fresh.preSealConfirmed || fresh.status !== 'COLLECTED'), cta: { role: 'collector', tab: 'verify', text: t('tools.guide.b5cta') } },
    ],
  };
}

export function JudgeGuide({ S, setTab, selectSpecimen }) {
  const { t } = useI18n();
  const { state } = S;
  const [open, setOpen] = useState(true);
  const [scenario, setScenario] = useState(null);
  const { target, steps } = scenario ? stepsFor(scenario, state, t) : { target: null, steps: [] };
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
    const { target: tg } = stepsFor(sc, state, t);
    if (tg) selectSpecimen(tg.id);
    S.setRole('collector'); setTab('specimens');
  };
  return (
    <div className="guide-bar" data-testid="judge-guide">
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong>🎯 {t('tools.guide.title')}</strong>
        <span className="small muted">{t('tools.guide.sub')}</span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-teal btn-sm" data-testid="guide-start-a" onClick={() => start('A')}>▶ {t('tools.guide.scenarioA')}</button>
          <button className="btn btn-outline btn-sm" data-testid="guide-start-b" onClick={() => start('B')}>▶ {t('tools.guide.scenarioB')}</button>
          <button className="btn btn-outline btn-sm" data-testid="judge-guide-toggle" onClick={() => setOpen(o => !o)}>{open ? t('tools.guide.hide') : t('tools.guide.show')}</button>
        </span>
      </div>
      {open && scenario && target && (
        <div style={{ marginTop: 10 }}>
          <div className="small" style={{ fontWeight: 700 }}>
            {t('tools.guide.scenarioPrefix', { scenario })} <span className="hash-mono">{target.id}</span> · {target.patCode} · {t('tools.guide.now')}: {t(`status.${target.status}`, null, target.status.replace(/_/g, ' '))}
          </div>
          <ol className="guide-steps">
            {steps.map((s, i) => (
              <li key={i} className={i === currentIdx ? 'current' : ''} data-guide-step={i}>
                <span aria-hidden>{s.done ? '✓' : i === currentIdx ? '▶' : '•'}</span> {s.label}
                {i === currentIdx && s.cta && <button className="btn btn-teal btn-sm" data-testid="guide-cta" style={{ marginLeft: 10 }} onClick={() => applyCta(s.cta)}>{s.cta.text}</button>}
              </li>
            ))}
          </ol>
          {currentIdx === -1 && <div className="msg ok" style={{ marginTop: 8 }}>{t('tools.guide.complete', { scenario })}</div>}
        </div>
      )}
      {open && !scenario && <p className="small muted" style={{ margin: '8px 0 0' }}>{t('tools.guide.pick')}</p>}
    </div>
  );
}
