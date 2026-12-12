import React, { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { BarcodeScanner, BarcodeFormat } from '@capacitor-mlkit/barcode-scanning';
import { RealBarcode } from './art.jsx';
import { assessDispatchScan } from '../lib/codes.js';
import { useI18n, useDateFmt } from '../lib/i18n.jsx';
import * as D from '../lib/domain.js';

/* ============ Scanner modal: camera (BarcodeDetector/jsQR) + paste payload ============ */
const fmtTransit = hours => {
  const h = Number(hours) || 0;
  if (h < 1 / 60) return 'Just now';
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  return `${h.toFixed(1)} hrs`;
};
const prettyTempBand = value => String(value || '').replace(/(\d)-(\d+)C\b/g, '$1–$2°C');
/** Tiny zero-dependency scan feedback: short high beep + 40ms buzz on success,
 *  low double-buzz on rejection. Safe no-op in headless/Node environments. */
export function playScanFeedback(ok = true) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ok ? 40 : [40, 40, 40]);
    }
    if (typeof window === 'undefined') return;
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return;
    const ctx = new AudioCtor();
    const beep = (freq, start, dur, gainPeak = 0.12) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t0 = ctx.currentTime + start;
      osc.type = ok ? 'sine' : 'square';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(t0); osc.stop(t0 + dur + 0.02);
    };
    if (ok) beep(880, 0, 0.12);
    else { beep(220, 0, 0.12, 0.09); beep(220, 0.16, 0.12, 0.09); }
    setTimeout(() => { try { ctx.close?.(); } catch {} }, 700);
  } catch { /* audio/vibration is best-effort only */ }
}

export function ScannerModal({ open, onClose, expectedStage, onVerified, signKey = null, myFacility = null, myRole = null, expectedSpecimenId = null, labReceipt = false }) {
  const { t, locale } = useI18n();
  const [paste, setPaste] = useState('');
  const [error, setError] = useState('');
  const [camError, setCamError] = useState('');
  const [camOn, setCamOn] = useState(false);
  const [camTorch, setCamTorch] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [packet, setPacket] = useState(null);
  const [packetText, setPacketText] = useState('');
  const [tubeScan, setTubeScan] = useState('');
  const [checkedTubes, setCheckedTubes] = useState([]);
  const [missingAck, setMissingAck] = useState(false);
  const [showMissingConfirm, setShowMissingConfirm] = useState(false);
  const videoRef = useRef(null), streamRef = useRef(null), timerRef = useRef(null);
  const packetRef = useRef(null);
  const checkedTubesRef = useRef([]);
  const setPacketSafe = (value) => { packetRef.current = value; setPacket(value); };
  const setCheckedTubesSafe = (next) => { checkedTubesRef.current = next; setCheckedTubes(next); };

  const stopCam = () => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    if (streamRef.current) { streamRef.current.getTracks().forEach(tk => tk.stop()); streamRef.current = null; }
    setCamOn(false); setCamTorch(false); setTorchSupported(false);
  };
  useEffect(() => {
    if (!open) {
      stopCam(); setError(''); setPaste(''); setPacketSafe(null); setPacketText('');
      setTubeScan(''); setCheckedTubesSafe([]); setMissingAck(false); setShowMissingConfirm(false);
    }
  }, [open]);
  useEffect(() => () => stopCam(), []);

  const assess = (text) => {
    const value = String(text || '').trim();
    if (!packetRef.current && /^BC-/i.test(value)) {
      setError('That is a tube barcode. Scan the dispatch packet QR first — the 1D barcode is only used to confirm each tube after the packet is loaded.');
      playScanFeedback(false);
      return;
    }
    const a = assessDispatchScan(text, { myFacility, myRole, expectedStage, scannedTubeId: expectedSpecimenId, signKey });
    if (!a.ok && labReceipt && a.verdict === 'wrong-stage') {
      const relaxed = assessDispatchScan(text, { myFacility, myRole, expectedStage: null, scannedTubeId: expectedSpecimenId, signKey });
      if (relaxed.ok && relaxed.payload?.v === 2) return finishAssessment(text, relaxed);
    }
    return finishAssessment(text, a);
  };
  const finishAssessment = (text, a) => {
    if (!a.ok) { setError(a.reason); playScanFeedback(false); return; }
    if (a.payload?.v === 2) {
      if (packetRef.current?.payload?.pkg === a.payload.pkg) return;
      const pre = myRole !== 'COURIER' && expectedSpecimenId && a.payload.ids.includes(String(expectedSpecimenId).toUpperCase())
        ? [String(expectedSpecimenId).toUpperCase()] : [];
      setPacketSafe(a); setPacketText(text); setTubeScan(expectedSpecimenId || '');
      setCheckedTubesSafe(pre); setMissingAck(false); setShowMissingConfirm(false); setError('');
      playScanFeedback(true);
      return;
    }
    stopCam();
    playScanFeedback(true);
    onVerified(text, a);
    onClose();
  };

  const recordTube = (explicit = null) => {
    const activePacket = packetRef.current;
    const value = String(explicit ?? tubeScan ?? '').trim().toUpperCase();
    if (!value || !activePacket) return;
    if (!activePacket.payload.ids.map(id => String(id).toUpperCase()).includes(value)) {
      setError(`Tube ${value} is not listed in packet ${activePacket.payload.pkg}.`);
      playScanFeedback(false);
      return;
    }
    const current = checkedTubesRef.current;
    if (current.includes(value)) return;
    setCheckedTubesSafe([...current, value]);
    setTubeScan('');
    setError('');
    playScanFeedback(true);
  };

  const missingTubes = packet ? packet.payload.ids.filter(id => !checkedTubes.includes(String(id).toUpperCase())) : [];
  const allMatched = !!packet && missingTubes.length === 0;

  const confirmPacket = () => {
    if (!packet) return;
    const ids = packet.payload.ids.map(id => String(id).toUpperCase());
    const typed = String(tubeScan || '').trim().toUpperCase();
    if (typed && !ids.includes(typed)) {
      setError(`Tube ${typed} is not listed in packet ${packet.payload.pkg}.`);
      playScanFeedback(false);
      return;
    }
    const effectiveChecked = typed && !checkedTubes.includes(typed) ? [...checkedTubes, typed] : checkedTubes;
    const effectiveMissing = ids.filter(id => !effectiveChecked.includes(id));
    const effectiveAll = effectiveMissing.length === 0;
    const a = assessDispatchScan(packetText, {
      myFacility, myRole, expectedStage: labReceipt && packet.payload?.v === 2 ? null : expectedStage,
      scannedTubeId: effectiveAll ? ids[0] : (effectiveChecked[0] || null),
      signKey,
    });
    if (!a.ok) { setError(a.reason); playScanFeedback(false); return; }
    if (!effectiveAll && !missingAck) {
      setShowMissingConfirm(true);
      setError(`Missing tube(s): ${effectiveMissing.join(', ')}. Tick the missing-tube warning below to confirm a partial bag.`);
      playScanFeedback(false);
      return;
    }
    stopCam();
    playScanFeedback(true);
    onVerified(packetText, {
      ...a,
      pkg: packet.payload.pkg,
      dispatchTs: packet.payload.dt,
      receivedAt: packet.receivedAt,
      elapsedHours: packet.elapsedHours,
      checkedTubes: effectiveChecked,
      missingTubes: effectiveMissing,
      qrVerified: true,
    });
    onClose();
  };

  const tubeResult = packet && tubeScan
    ? assessDispatchScan(packetText, { myFacility, myRole, expectedStage, scannedTubeId: tubeScan, signKey })
    : null;
  const isLabRole = /^(labtech|pathologist|LAB_TECH|PATHOLOGIST)$/i.test(String(myRole || ''));
  const destinationMatches = packet && myFacility && isLabRole
    ? String(packet.payload.to).trim().toLowerCase() === String(myFacility).trim().toLowerCase()
    : null;

  const toggleTorch = async () => {
    try {
      const track = streamRef.current?.getVideoTracks?.()[0];
      if (!track || !track.getCapabilities?.().torch) { setTorchSupported(false); return; }
      const next = !camTorch;
      await track.applyConstraints({ advanced: [{ torch: next }] });
      setCamTorch(next);
    } catch {
      setTorchSupported(false);
      setCamTorch(false);
    }
  };

  const startWebCam = async () => {
    setCamError(''); setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) throw new Error('video element missing');
      video.srcObject = stream;
      await video.play();
      setCamOn(true);
      try {
        const track = stream.getVideoTracks?.()[0];
        setTorchSupported(Boolean(track?.getCapabilities?.().torch));
      } catch { setTorchSupported(false); }
      const hasDetector = typeof window !== 'undefined' && 'BarcodeDetector' in window;
      let detector = null;
      if (hasDetector) { try { detector = new window.BarcodeDetector({ formats: ['qr_code', 'code_128'] }); } catch { detector = null; } }
      let jsQrFn = null;
      if (!detector) {
        try { ({ default: jsQrFn } = await import('jsqr')); } catch { jsQrFn = null; }
        if (packetRef.current) {
          setError('Browser webcam reads QR only — type or USB-scan the printed BC-… barcode below');
          setTimeout(() => { try { document.querySelector('[data-testid="packet-tube-input"]')?.focus(); } catch {} }, 60);
        }
      }
      const canvas = document.createElement('canvas');
      timerRef.current = setInterval(async () => {
        if (!video || video.videoWidth === 0) return;
        try {
          if (detector) {
            const codes = await detector.detect(video);
            if (codes?.length) {
              const active = packetRef.current;
              const rawOf = c => String(c?.rawValue || '');
              const hit = active
                ? codes.find(c => /^BC-/i.test(rawOf(c)))
                : codes.find(c => /qr/i.test(String(c?.format || '')) && !/^BC-/i.test(rawOf(c)))
                  || codes.find(c => !/^BC-/i.test(rawOf(c)));
              if (hit && rawOf(hit)) {
                if (active) recordTube(rawOf(hit));
                else assess(rawOf(hit));
              }
            }
          } else if (jsQrFn) {
            const scale = Math.min(1, 720 / video.videoWidth);
            canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
            canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
            const g = canvas.getContext('2d', { willReadFrequently: true });
            g.drawImage(video, 0, 0, canvas.width, canvas.height);
            const img = g.getImageData(0, 0, canvas.width, canvas.height);
            const hit = jsQrFn(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
            if (hit?.data) assess(hit.data);
          }
        } catch { /* transient frame errors ignored */ }
      }, 250);
    } catch (e) {
      setCamError(t('tools.scan.cameraUnavailable', { name: e?.name || t('tools.scan.errorWord') }));
    }
  };

  const startNativeScan = async () => {
    setCamError(''); setError('');
    const tubeMode = Boolean(packetRef.current);
    try {
      const perm = await BarcodeScanner.requestPermissions();
      if (perm?.camera !== 'granted' && perm?.camera !== 'limited') {
        setCamError('Camera permission denied. Enable camera access in Android settings, or paste the payload below.');
        return;
      }
      try {
        if (typeof BarcodeScanner.isGoogleBarcodeScannerModuleAvailable === 'function') {
          const availability = await BarcodeScanner.isGoogleBarcodeScannerModuleAvailable();
          const available = availability?.available ?? availability;
          if (available === false && typeof BarcodeScanner.installGoogleBarcodeScannerModule === 'function') {
            try { await BarcodeScanner.installGoogleBarcodeScannerModule(); } catch { /* offline */ }
          }
        }
      } catch { /* continue to scan */ }
      const { barcodes } = await BarcodeScanner.scan({
        formats: tubeMode ? [BarcodeFormat.Code128] : [BarcodeFormat.QrCode],
      });
      const list = Array.isArray(barcodes) ? barcodes : [];
      const rawOf = b => b?.rawValue || b?.displayValue || '';
      const hit = tubeMode
        ? list.find(b => /^BC-/i.test(rawOf(b))) || list.find(b => String(b?.format || '').toUpperCase().includes('CODE_128')) || list[0]
        : list.find(b => String(b?.format || '').toUpperCase().includes('QR')) || list.find(b => !/^BC-/i.test(rawOf(b))) || list[0];
      const raw = rawOf(hit);
      if (!raw) {
        setError(tubeMode ? 'No tube Code-128 barcode detected. Point at the printed tube label.' : 'No dispatch QR detected. Point at the signed packet QR — tube barcodes are only used after the packet is open.');
        return;
      }
      if (tubeMode) recordTube(raw);
      else assess(raw);
    } catch (e) {
      if (/cancel/i.test(`${e?.message || ''} ${e?.name || ''}`)) return;
      setCamError('Native scanner unavailable — switching to browser camera…');
      await startWebCam();
    }
  };

  const startCam = async () => {
    if (Capacitor.isNativePlatform()) { await startNativeScan(); return; }
    await startWebCam();
  };

  const verifyPaste = () => {
    if (!String(paste || '').trim()) {
      setError('Paste a decoded QR payload first, or tap “Start camera scan”.');
      playScanFeedback(false);
      return;
    }
    assess(paste);
  };

  const preferPaste = !Capacitor.isNativePlatform() && /^(labtech|pathologist|LAB_TECH|PATHOLOGIST)$/i.test(String(myRole || ''));

  const cameraBlock = (
    <div className="scanner-camera-block" style={{ marginTop: 12 }}>
      <video ref={videoRef} playsInline muted style={{ width: '100%', maxHeight: 260, background: '#0F172A', borderRadius: 10, display: camOn ? 'block' : 'none' }} />
      {camError && <div className="msg err">{camError}</div>}
      {!camOn
        ? <button className="btn btn-teal btn-sm" onClick={startCam}>{packet ? t('tools.scan.packet.scanTube') : t('tools.scan.packet.startScan')}</button>
        : <button className="btn btn-outline btn-sm" onClick={stopCam}>{t('tools.scan.stopCamera')}</button>}
      {camOn && torchSupported && (
        <button className="btn btn-outline btn-sm" data-testid="camera-torch-btn" style={{marginLeft:8}} onClick={toggleTorch}>
          {camTorch ? t('tools.scan.packet.torchOn') : t('tools.scan.packet.torch')}
        </button>
      )}
      <span className="small muted" style={{ marginLeft: 10 }}>{packet ? t('tools.scan.packet.pointTube') : t('tools.scan.packet.pointPacket')}</span>
    </div>
  );

  const pasteBlock = (
    <details className="scanner-paste-fallback" open={!Capacitor.isNativePlatform()} style={{ marginTop: 14 }}>
      <summary className="small muted">{t('tools.scan.packet.pasteSummary')}</summary>
      <label className="field" style={{ marginTop: 8 }}><span>{t('tools.scan.pasteLabel')}</span>
        <textarea data-testid="qr-paste-input" rows={3} value={paste} onChange={e => setPaste(e.target.value)}
          placeholder='{"v":2,"pkg":"PKG-…","ids":["BC-…"],"to":"District Lab",…,"sig":"…"}' /></label>
      <button className="btn btn-teal" data-testid="qr-paste-verify" onClick={verifyPaste}>{t('tools.scan.verifyLocally')}</button>
    </details>
  );

  if (!open) return null;
  return (
    <div className="modal-backdrop" role="dialog" aria-label={t('tools.scan.aria')}>
      <div className="modal-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h3 style={{ margin: 0 }}>{t('tools.scan.packet.title')}</h3>
          <span className="small muted">{expectedStage ? t('tools.scan.packet.stage', { stage: expectedStage }) : t('tools.scan.packet.offline')}</span>
          <button className="btn btn-outline btn-sm" style={{ marginLeft: 'auto' }} onClick={() => { stopCam(); onClose(); }}>{t('common.close')}</button>
        </div>
        {preferPaste ? (
          <>
            {pasteBlock}
            <details className="scanner-camera-optional" style={{ marginTop: 12 }}>
              <summary className="small muted">{t('tools.scan.packet.cameraOptional')}</summary>
              {cameraBlock}
            </details>
          </>
        ) : (
          <>
            {cameraBlock}
            {pasteBlock}
          </>
        )}
        {error && <div className="msg err" data-testid="qr-verify-error">{error}</div>}
        {packet && (
          <div className="packet-verify-card" data-testid="packet-verification-card" style={{ border: '1px solid #a7f3d0', background: '#f4faf8', borderRadius: 10, padding: '12px 14px', marginTop: 12 }}>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <strong>{t('tools.scan.packet.cardTitle', { pkg: packet.payload.pkg })}</strong>
              <span className="status AUTHORISED" style={{ padding: '5px 10px' }}>{t('tools.scan.packet.verified')}</span>
              {destinationMatches !== null ? (
                <span className={`status ${destinationMatches ? 'AUTHORISED' : 'REJECTED'}`} style={{ padding: '5px 10px' }} data-testid="packet-destination-badge">
                  {destinationMatches ? t('tools.scan.packet.destMatch') : t('tools.scan.packet.destWrong')}
                </span>
              ) : (
                <span className="status AUTHORISED" style={{ padding: '5px 10px' }} data-testid="packet-destination-pill">{t('tools.scan.packet.deliverTo', { to: packet.payload.to })}</span>
              )}
            </div>
            <div className="packet-steps" data-testid="packet-steps" style={{display:'flex',gap:6,flexWrap:'wrap',alignItems:'center',marginTop:8,fontSize:11.5,fontWeight:700}}>
              <span className="status AUTHORISED" style={{padding:'3px 8px'}}>{t('tools.scan.packet.step1')}</span>
              <span className="muted">→</span>
              <span className={`status ${allMatched ? 'AUTHORISED' : 'COLLECTED'}`} style={{padding:'3px 8px'}}>{t('tools.scan.packet.step2')}</span>
            </div>
            <div className="small" style={{ marginTop: 8, lineHeight: 1.6 }}>
              <div><strong>{t('tools.scan.packet.dispatcher')}:</strong> {packet.payload.dsp} <span className="muted">({packet.payload.from})</span></div>
              <div><strong>{t('tools.scan.packet.dispatched')}:</strong> {new Date(packet.payload.dt).toLocaleString(locale)}</div>
              <div><strong>{t('tools.scan.packet.received')}:</strong> {new Date(packet.receivedAt).toLocaleString(locale)} · <strong>{t('tools.scan.packet.elapsed')}:</strong> <span style={{ whiteSpace: 'nowrap' }}>{fmtTransit(packet.elapsedHours)}</span></div>
              <div><strong>{t('tools.scan.packet.destination')}:</strong> {packet.payload.to}</div>
              <div><strong>{t('tools.scan.packet.handlingRule')}:</strong>{' '}
                <span className={`status ${/do not refrigerate|ambient/i.test(packet.payload.tmp) ? 'QUARANTINED' : 'RECEIVED'}`} style={{ padding: '3px 8px' }} data-testid="packet-handling-rule">
                  {prettyTempBand(packet.payload.tmp)}
                </span>
              </div>
              <div><strong>{t('tools.scan.packet.expectedTubes')}:</strong> {packet.payload.ids.map(id => {
                const matched = checkedTubes.includes(String(id).toUpperCase());
                return <span key={id} className="hash-mono" style={{ marginRight: 8, color: matched ? '#0f766e' : undefined }}>{matched ? '✓' : '○'} {id}</span>;
              })}</div>
              <div data-testid="packet-tube-progress"><strong>{t('tools.scan.packet.matched', { done: checkedTubes.length, total: packet.payload.ids.length })}</strong>{checkedTubes.length === packet.payload.ids.length ? ` — ${t('tools.scan.packet.allMatched', { total: packet.payload.ids.length })}` : ''}</div>
            </div>
            <div className="inline-form" style={{ marginTop: 10, alignItems: 'flex-end' }}>
              <label className="field" style={{ margin: 0, flex: 1, minWidth: 170 }}><span>{t('tools.scan.packet.confirmTubeLabel')}</span>
                <input data-testid="packet-tube-input" value={tubeScan} onChange={e => setTubeScan(e.target.value.toUpperCase())} placeholder={packet.payload.ids[0] || 'BC-...'}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); recordTube(); } }} /></label>
              <button className="btn btn-outline btn-sm" type="button" data-testid="packet-check-tube" onClick={() => recordTube()}>{t('tools.scan.packet.checkTube')}</button>
            </div>
            {tubeResult && !tubeResult.ok && <div className="msg err" data-testid="packet-tube-error">{tubeResult.reason}</div>}
            {tubeResult && tubeResult.ok && <div className="msg ok" data-testid="packet-tube-ok">{t('tools.scan.packet.tubeOk', { id: tubeScan, pkg: packet.payload.pkg })}</div>}
            {packet.payload.ids.length > 1 && missingTubes.length > 0 && (
              <button className="btn btn-teal btn-sm" type="button" data-testid="packet-scan-next" style={{ marginTop: 8 }}
                onClick={() => { if (Capacitor.isNativePlatform()) startNativeScan(); else if (!camOn) startCam(); }}>
                {t('tools.scan.packet.scanNext', { count: missingTubes.length })}
              </button>
            )}
            {!allMatched && showMissingConfirm && (
              <label className="checkrow" style={{ marginTop: 8 }} data-testid="packet-missing-row">
                <input type="checkbox" data-testid="packet-missing-ack" checked={missingAck} onChange={e => setMissingAck(e.target.checked)} />
                <span>{t('tools.scan.packet.missingPrefix')} <span className="hash-mono">{missingTubes.join(', ')}</span> {t('tools.scan.packet.missingSuffix')}</span>
              </label>
            )}
            <button className="btn btn-teal btn-sm" type="button" data-testid="packet-confirm-tube" onClick={confirmPacket}>
              {allMatched ? t('tools.scan.packet.confirmAll') : t('tools.scan.packet.confirm')}
            </button>
          </div>
        )}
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
