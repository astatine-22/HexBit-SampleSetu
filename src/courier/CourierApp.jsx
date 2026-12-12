import React, { useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store.jsx';
import * as D from '../lib/domain.js';
import { getApiBase, setApiBase, apiUrl } from '../lib/api.js';
import { ScannerModal } from '../components/tools.jsx';
import './courier.css';

const fmt = ts => (ts ? new Date(ts).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const riderName = S => S.auth?.user?.name || D.ROLES.courier.actor;
const tempBandFor = spec => {
  const w = D.tempWindowFor(spec?.testType);
  return w.maxC <= 0 ? `${w.minC}–${w.maxC}°C frozen` : w.doNotRefrigerate ? `${w.minC}–${w.maxC}°C ambient` : `${w.minC}–${w.maxC}°C`;
};
const prettyTempBand = value => String(value || '').replace(/(\d)-(\d+)C\b/g, '$1–$2°C');
const handlingFor = spec => {
  const w = D.tempWindowFor(spec?.testType);
  if (w.maxC <= 0) return { label: `❄ Frozen ${w.minC}–${w.maxC}°C`, tone: 'cold' };
  if (w.doNotRefrigerate) return { label: `⚠ Ambient ${w.minC}–${w.maxC}°C — DO NOT put on ice!`, tone: 'amber' };
  if (w.minC === 2 && w.maxC === 8) return { label: `❄ Keep in Cold Box 2–8°C`, tone: 'cold' };
  if (w.maxC >= 30) return { label: `Dry ${w.minC}–${w.maxC}°C`, tone: 'dry' };
  return { label: `Controlled ${w.minC}–${w.maxC}°C`, tone: 'cold' };
};
const elapsedLabel = spec => {
  const start = spec?.dispatchedAt || spec?.collectedAt;
  const ms = start ? Date.now() - new Date(start).getTime() : 0;
  if (!Number.isFinite(ms) || ms <= 0) return 'just now';
  const mins = Math.floor(ms / 60000);
  return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
};
const packetMetaFrom = a => (a?.payload?.v === 2 ? {
  pkg: a.pkg || a.payload.pkg,
  dispatchTs: a.dispatchTs || a.payload.dt,
  receivedAt: a.receivedAt,
  elapsedHours: a.elapsedHours,
  checkedTubes: a.checkedTubes || [],
  missingTubes: a.missingTubes || [],
} : null);

function ServerUrlField({ S, compact = false }) {
  const [url, setUrl] = useState(() => getApiBase());
  return (
    <details className={`courier-server-url${compact ? ' compact' : ''}`} data-testid="courier-server-url">
      <summary>Server URL</summary>
      <div className="courier-server-row">
        <input value={url} onChange={e => setUrl(e.target.value)} placeholder="http://192.168.1.10:8787" data-testid="courier-server-input" />
        <button type="button" className="courier-btn courier-btn-outline" data-testid="courier-server-save"
          onClick={() => { setApiBase(url); window.location.reload(); }}>Save</button>
      </div>
      <span className="courier-muted">Point this phone at the LAN/HTTPS API origin. Web builds stay relative.</span>
    </details>
  );
}

function CourierAuth({ S }) {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const online = S.state.online !== false;
  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    const r = await S.loginWith(identifier.trim(), password);
    if (!r.ok) setError(r.error || 'Sign-in failed.');
    setBusy(false);
  };
  return (
    <div className="courier-auth" data-testid="courier-auth">
      <header className="courier-auth-head">
        <div>
          <strong>sample_setu Courier</strong>
          <span>Rider transit &amp; delivery</span>
        </div>
        <span className={`courier-pill ${online ? 'ok' : 'off'}`}>{online ? 'Online' : 'Offline'}</span>
      </header>
      <div className="courier-auth-body">
        <h1>Courier sign in</h1>
        <p>Use your mobile number or Courier ID. This app is only for specimen pickup, transit and lab drop-off.</p>
        <form onSubmit={submit}>
          <label className="courier-field"><span>Mobile Number or Courier ID</span>
            <input data-testid="courier-auth-id" value={identifier} onChange={e => setIdentifier(e.target.value)}
              placeholder="ACT-CUR-01 or +919876543211" autoComplete="username" required />
          </label>
          <label className="courier-field"><span>Password</span>
            <input data-testid="courier-auth-password" type="password" value={password} onChange={e => setPassword(e.target.value)}
              placeholder="Demo@1234" autoComplete="current-password" required />
          </label>
          {error && <div className="courier-error" data-testid="courier-auth-error">{error}</div>}
          {S.msg && <div className={`courier-msg ${S.msg.kind}`}>{S.msg.text}</div>}
          <button className="courier-btn courier-btn-primary courier-btn-wide" data-testid="courier-auth-submit" type="submit" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <ServerUrlField S={S} />
      </div>
    </div>
  );
}

function WrongRole({ S }) {
  return (
    <div className="courier-auth" data-testid="courier-wrong-role">
      <header className="courier-auth-head"><div><strong>sample_setu Courier</strong><span>Rider transit &amp; delivery</span></div></header>
      <div className="courier-auth-body">
        <h1>Courier access only</h1>
        <p>This app is strictly for Courier / Transit staff. The signed-in account is <strong>{S.auth?.user?.role}</strong> — use the main web portal for PHC, lab or admin workflows.</p>
        <button type="button" className="courier-btn courier-btn-outline courier-btn-wide" onClick={() => S.signOut()}>Sign Out</button>
      </div>
    </div>
  );
}

function DeliveryCard({ spec, S, onScan }) {
  const [temp, setTemp] = useState('4.5');
  const [reason, setReason] = useState(D.DELAY_REASONS[0]);
  const [error, setError] = useState('');
  const handling = handlingFor(spec);
  const otpSession = S.otpSession?.specimenId === spec.id ? S.otpSession : null;
  const act = async (fn) => {
    setError('');
    try { await fn(); }
    catch (e) { setError(e.message); S.setMsg({ kind: 'err', text: e.message }); }
  };
  return (
    <article className="courier-delivery-card" data-testid={`courier-delivery-${spec.id}`}>
      <div className="courier-delivery-top">
        <strong className="courier-mono">{spec.id}</strong>
        <span className={`courier-pill ${spec.status === 'WITH_COURIER' ? 'transit' : 'ready'}`}>{spec.status.replace(/_/g, ' ')}</span>
      </div>
      <div className="courier-delivery-route">
        <span>from {spec.phc}</span>
        <strong>→ {spec.assignedLab || 'District Lab'}</strong>
      </div>
      <div className="courier-delivery-meta">
        <span>{D.visibleTestLabel(spec, 'courier')}</span>
        <span>{elapsedLabel(spec)}</span>
      </div>
      <div className={`courier-handling ${handling.tone}`}>{handling.label}</div>
      {error && <div className="courier-error" data-testid={`courier-error-${spec.id}`}>{error}</div>}
      {(spec.excursion || D.isStuck(spec)) && (
        <div className="courier-alert">{spec.excursion ? '⚠ Cold-chain excursion on record' : `⏱ STUCK — ${D.isStuck(spec)}`}</div>
      )}
      {spec.status === 'WITH_COURIER' && (
        <>
          <div className="courier-inline-actions">
            <label className="courier-field"><span>Temp °C</span>
              <input type="number" step="0.1" value={temp} onChange={e => setTemp(e.target.value)} data-testid={`courier-temp-${spec.id}`} />
            </label>
            <button type="button" className="courier-btn courier-btn-outline" data-testid={`courier-log-temp-${spec.id}`} onClick={() => act(() => S.recordTemp(spec.id, temp))}>Log Temp</button>
          </div>
          <div className="courier-inline-actions">
            <label className="courier-field grow"><span>Delay reason</span>
              <select value={reason} onChange={e => setReason(e.target.value)} data-testid={`courier-delay-${spec.id}`}>
                {D.DELAY_REASONS.map(r => <option key={r}>{r}</option>)}
              </select>
            </label>
            <button type="button" className="courier-btn courier-btn-outline" data-testid={`courier-report-delay-${spec.id}`} onClick={() => act(() => S.reportDelay(spec.id, { reason }))}>Report Delay</button>
          </div>
          <button type="button" className="courier-btn courier-btn-primary courier-btn-wide" data-testid={`courier-handoff-${spec.id}`} onClick={() => onScan?.(spec.id)}>
            📷 Scan Lab Receipt QR
          </button>
          <details className="courier-otp-fallback">
            <summary>Offline OTP fallback</summary>
            <button type="button" className="courier-btn courier-btn-outline courier-btn-wide" data-testid={`courier-otp-btn-${spec.id}`} onClick={() => act(() => S.issueOtp(spec.id))}>
              Show drop-off OTP
            </button>
            {otpSession && (
              <div className="courier-dropoff" data-testid={`courier-dropoff-${spec.id}`}>
                <div>
                  <span className="courier-muted">Lab drop-off OTP</span>
                  <div className="courier-otp">{otpSession.otp}</div>
                  <span className="courier-muted">{spec.phc} → {spec.assignedLab}</span>
                </div>
              </div>
            )}
          </details>
        </>
      )}
    </article>
  );
}

function DeliveryList({ title, items, empty, S, onScan }) {
  return (
    <section className="courier-section">
      <h2>{title} <span>{items.length}</span></h2>
      {items.length ? items.map(s => <DeliveryCard key={s.id} spec={s} S={S} onScan={onScan} />) : <p className="courier-muted">{empty}</p>}
    </section>
  );
}

function ScanTab({ S, scanOpen, setScanOpen, scanAssessment, setScanAssessment }) {
  const [otpById, setOtpById] = useState({});
  const [err, setErr] = useState('');
  const [v1Barcode, setV1Barcode] = useState('');
  const packet = scanAssessment?.payload?.v === 2 ? scanAssessment : null;
  const packetMeta = packetMetaFrom(scanAssessment);
  const packetIds = packet?.payload?.ids || [];
  const specs = packetIds.map(id => S.state.specimens.find(s => s.id === id)).filter(Boolean);
  const checked = (packet?.checkedTubes || []).map(x => String(x).toUpperCase());
  const allMatched = !!packet && packetIds.length > 0
    && packetIds.every(id => checked.includes(String(id).toUpperCase()))
    && (packet.missingTubes || []).length === 0;
  const pickupIds = packetIds.filter(id => {
    const s = S.state.specimens.find(x => x.id === id);
    return !s || s.status === 'COLLECTED';
  });
  const receiveIds = packetIds.filter(id => {
    const s = S.state.specimens.find(x => x.id === id);
    return s?.status === 'WITH_COURIER';
  });
  const confirmAll = async (ids, mode) => {
    if (!allMatched) { setErr('Match all tube barcode(s) (BC-…) before marking received.'); return; }
    setErr('');
    try {
      for (const id of ids) {
        const verdict = await S.verifyCourierScan(id, packet);
        if (verdict && verdict.ok === false) throw new Error(verdict.reason || 'Server details do not match this tube/packet.');
      }
      await S.confirmPacketReceiptMany(ids, packet, mode);
    }
    catch (e) { setErr(e.message); }
  };
  const handling = packet ? (/do not refrigerate|ambient/i.test(packet.payload.tmp) ? 'amber' : 'cold') : 'cold';
  const accept = async (id) => {
    setErr('');
    try {
      await S.acceptOtp(id, otpById[id] || '', packetMeta);
      setOtpById(prev => ({ ...prev, [id]: '' }));
    } catch (e) { setErr(e.message); }
  };
  return (
    <div className="courier-tab-body">
      <button className="courier-btn courier-btn-primary courier-scan-primary" data-testid="courier-scan-primary" onClick={() => setScanOpen(true)}>
        📷 Scan Dispatch QR
      </button>
      <ScannerModal open={scanOpen} onClose={() => setScanOpen(false)} expectedStage={null} signKey={S.auth?.routeKeyHex || null}
        myRole="COURIER" myFacility={S.auth?.user?.facility_id}
        onVerified={(text, a) => setScanAssessment(a)} />
      {err && <div className="courier-error">{err}</div>}
      {!scanAssessment ? (
        <div className="courier-empty-scan">
          <strong>Scan-first pickup</strong>
          <p>Scan the sender's v:2 Dispatch Packet QR, then confirm each physical tube's Code-128 barcode.</p>
        </div>
      ) : scanAssessment.payload?.v !== 2 ? (
        (() => {
          const id = String(scanAssessment.payload?.id || '').toUpperCase();
          const spec = S.state.specimens.find(s => s.id === id);
          const matched = v1Barcode.trim().toUpperCase() === id;
          const mode = spec?.status === 'WITH_COURIER' ? 'RECEIVED' : 'WITH_COURIER';
          const confirm = async () => {
            if (!matched) return;
            setErr('');
            try {
              await S.confirmPacketReceiptMany([id], {
                qrVerified: true, checkedTubes: [id], missingTubes: [],
                payload: { v: 2, pkg: `HANDOFF-${id}`, ids: [id], from: spec?.phc || 'PHC', to: spec?.assignedLab || 'District Lab', dt: new Date().toISOString(), tmp: '2-8C' },
              }, mode);
            } catch (e) { setErr(e.message); }
          };
          return (
            <div className="courier-summary" data-testid="courier-handoff-summary">
              <strong>✓ Handoff QR Verified</strong>
              <p>Specimen {id || '—'} · stage {scanAssessment.payload?.st || '—'}. Step 2: match the physical BC-… barcode.</p>
              <label className="courier-field"><span>Match Tube Barcode (BC-…)</span>
                <input value={v1Barcode} onChange={e => setV1Barcode(e.target.value.toUpperCase())} placeholder={id || 'BC-...'} data-testid="courier-v1-barcode" /></label>
              {!matched && <div className="courier-alert" data-testid="courier-v1-barcode-warning">Barcode must match {id || 'the scanned tube'} before confirming.</div>}
              <button type="button" className="courier-btn courier-btn-primary courier-btn-wide" data-testid="courier-v1-confirm" disabled={!matched} onClick={confirm}>
                {mode === 'RECEIVED' ? '✓ Barcode Matched — Mark Received at Lab' : '✓ Barcode Matched — Confirm Pickup (In Transit)'}
              </button>
            </div>
          );
        })()
      ) : (
        <div className="courier-summary" data-testid="courier-packet-summary">
          <div className="courier-summary-head">
            <strong>{packet.payload.pkg}</strong>
            <span className="courier-pill ok">packet verified</span>
          </div>
          <dl>
            <dt>From</dt><dd>{packet.payload.from} <span className="courier-muted">· {packet.payload.dsp} · {fmt(packet.payload.dt)}</span></dd>
            <dt>Deliver To</dt><dd className="courier-destination" data-testid="courier-packet-destination">{packet.payload.to}</dd>
            <dt>Handling Rule</dt><dd className={`courier-handling ${handling}`} data-testid="courier-packet-handling">{prettyTempBand(packet.payload.tmp)}</dd>
            <dt>Tubes ({packetIds.length})</dt><dd>
              <ul className="courier-tube-list">
                {packetIds.map(id => {
                  const matched = (packet.checkedTubes || []).includes(id);
                  const spec = S.state.specimens.find(s => s.id === id);
                  return <li key={id} data-testid={`courier-packet-tube-${id}`}>
                    <span className="courier-mono">{matched ? '✓' : '○'} {id}</span>
                    <span className="courier-muted">{spec ? spec.status.replace(/_/g, ' ') : 'not in local ledger'}</span>
                  </li>;
                })}
              </ul>
            </dd>
          </dl>
          {!allMatched && (
            <div className="courier-alert" data-testid="courier-barcode-warning">
              Match all tube barcode(s) ({packetIds.join(', ')}) before marking received.
            </div>
          )}
          <div className="courier-scan-actions">
            {pickupIds.length > 0 && (
              <button type="button" className="courier-btn courier-btn-primary courier-btn-wide" data-testid="courier-confirm-pickup"
                disabled={!allMatched} onClick={() => confirmAll(pickupIds, 'WITH_COURIER')}>
                ✓ Barcode Matched — Confirm Pickup (In Transit)
              </button>
            )}
            {receiveIds.length > 0 && (
              <button type="button" className="courier-btn courier-btn-primary courier-btn-wide" data-testid="courier-mark-received"
                disabled={!allMatched} onClick={() => confirmAll(receiveIds, 'RECEIVED')}>
                ✓ Barcode Matched — Mark Received at Lab
              </button>
            )}
          </div>
          <details className="courier-otp-fallback" data-testid="courier-otp-fallback">
            <summary>Offline OTP fallback</summary>
            {specs.some(s => s.status === 'COLLECTED') && (
              <div className="courier-accept-block">
                <h3>Accept Pickup Custody (OTP)</h3>
                {specs.filter(s => s.status === 'COLLECTED').map(s => (
                  <div className="courier-accept-row" key={s.id}>
                    <span className="courier-mono">{s.id}</span>
                    <input inputMode="numeric" maxLength={6} placeholder="6-digit OTP" value={otpById[s.id] || ''}
                      onChange={e => setOtpById(prev => ({ ...prev, [s.id]: e.target.value.replace(/\D/g, '').slice(0, 6) }))}
                      data-testid={`courier-pickup-otp-${s.id}`} />
                    <button type="button" className="courier-btn courier-btn-primary" data-testid={`courier-pickup-accept-${s.id}`} onClick={() => accept(s.id)}>Accept custody</button>
                  </div>
                ))}
              </div>
            )}
            {specs.some(s => s.status === 'WITH_COURIER') && (
              <div className="courier-dropoff-list">
                <h3>At Lab Drop-off (OTP)</h3>
                {specs.filter(s => s.status === 'WITH_COURIER').map(s => (
                  <div className="courier-dropoff-row" key={s.id}>
                    <span className="courier-mono">{s.id}</span>
                    <button type="button" className="courier-btn courier-btn-outline" data-testid={`courier-dropoff-issue-${s.id}`} onClick={async () => { try { await S.issueOtp(s.id); } catch (e) { setErr(e.message); } }}>Show Lab Drop-off OTP</button>
                    {S.otpSession?.specimenId === s.id && (
                      <div className="courier-dropoff" data-testid={`courier-dropoff-otp-${s.id}`}>
                        <div><span className="courier-muted">Drop-off OTP</span><div className="courier-otp">{S.otpSession.otp}</div><span className="courier-muted">Scan the Lab Receipt QR on the lab website.</span></div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </details>
        </div>
      )}
    </div>
  );
}

function DeliveriesTab({ S, onScan }) {
  const withCourier = S.state.specimens.filter(s => s.status === 'WITH_COURIER');
  const ready = S.state.specimens.filter(s => s.status === 'COLLECTED');
  return (
    <div className="courier-tab-body">
      <DeliveryList title="In My Bag (Deliver Now)" items={withCourier} empty="Nothing in your bag right now." S={S} onScan={onScan} />
      <DeliveryList title="Ready for Pickup" items={ready} empty="No tubes waiting for pickup." S={S} onScan={onScan} />
    </div>
  );
}

function ProfileTab({ S }) {
  const pending = S.state.ledger.filter(e => e.sync === 'pending').length;
  const [syncMsg, setSyncMsg] = useState('');
  const doSync = async () => {
    setSyncMsg('Syncing…');
    await S.sync();
    const r = await S.refreshSpecimens();
    setSyncMsg(r.ok ? `Specimens refreshed (${r.count}).` : `Offline or unavailable — local queue preserved.`);
  };
  const user = S.auth?.user || {};
  return (
    <div className="courier-tab-body">
      <section className="courier-section">
        <h2>Sync</h2>
        <div className="courier-sync-row">
          <span><strong>{pending}</strong> pending offline event(s)</span>
          <button type="button" className="courier-btn courier-btn-primary" data-testid="courier-sync-now" onClick={doSync}>Sync Now</button>
        </div>
        {syncMsg && <p className="courier-muted" data-testid="courier-sync-msg">{syncMsg}</p>}
      </section>
      <section className="courier-section">
        <h2>Rider &amp; Device</h2>
        <dl className="courier-profile">
          <dt>Rider</dt><dd>{user.name || D.ROLES.courier.actor}</dd>
          <dt>Actor Token</dt><dd className="courier-mono">{user.actor_token || user.user_id || '—'}</dd>
          <dt>Route / Facility</dt><dd>{user.facility_id || '—'}</dd>
          <dt>Bound Device</dt><dd className="courier-mono">{S.auth?.deviceId || 'local'}</dd>
          <dt>Session</dt><dd>{S.auth?.offline || !S.auth?.token ? 'Offline cached' : 'Server-verified'}</dd>
        </dl>
        <ServerUrlField S={S} compact />
        <button type="button" className="courier-btn courier-btn-outline courier-btn-wide" data-testid="courier-sign-out" onClick={() => S.signOut()}>Sign Out</button>
      </section>
    </div>
  );
}

export default function CourierApp() {
  const S = useStore();
  const [tab, setTab] = useState('scan');
  const [scanOpen, setScanOpen] = useState(false);
  const [scanAssessment, setScanAssessment] = useState(null);
  const [lastSync, setLastSync] = useState(null);
  const user = S.auth?.user;
  const demo = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('demo') === '1';
  const isCourier = user?.role === 'COURIER';
  const online = S.state.online !== false;

  useEffect(() => {
    if (S.auth?.token && isCourier && online) void S.refreshSpecimens();
  }, [S.auth?.token, isCourier, online]);

  useEffect(() => {
    if (!S.auth?.token || !online || demo) return undefined;
    let alive = true;
    let es = null;
    const refresh = async () => {
      const r = await S.refreshSpecimens();
      if (alive && r?.ok) setLastSync(new Date().toISOString());
    };
    const timer = setInterval(refresh, 8000);
    try {
      es = new EventSource(apiUrl(`/api/events/stream?token=${encodeURIComponent(S.auth.token)}`));
      es.addEventListener('update', refresh);
    } catch { es = null; }
    return () => { alive = false; clearInterval(timer); es?.close(); };
  }, [S.auth?.token, online, demo]);

  useEffect(() => {
    if (!S.auth?.token || !online) return;
    if (tab === 'scan' || tab === 'deliveries') void S.refreshSpecimens();
  }, [tab, S.auth?.token, online]);

  useEffect(() => {
    setScanOpen(false);
    setScanAssessment(null);
  }, [S.auth?.token]);

  const tabs = useMemo(() => [
    ['scan', '📷', 'Scan'],
    ['deliveries', '🚚', 'Deliveries'],
    ['profile', '🛠', 'Sync & Me'],
  ], []);

  if (!user) return <CourierAuth S={S} />;
  if (!isCourier && !demo) return <WrongRole S={S} />;

  return (
    <div className="courier-app">
      <header className="courier-topbar">
        <div>
          <strong>sample_setu Courier</strong>
          <span>{user.name || D.ROLES.courier.actor} · {user.facility_id || 'Transit route'}{lastSync ? ` · synced ${fmt(lastSync)}` : ''}</span>
        </div>
        <span className={`courier-pill ${online ? 'ok' : 'off'}`} data-testid="courier-online-pill">{online ? 'Online' : 'Offline'}</span>
      </header>
      <main className="courier-main">
        {tab === 'scan' && <ScanTab S={S} scanOpen={scanOpen} setScanOpen={setScanOpen} scanAssessment={scanAssessment} setScanAssessment={setScanAssessment} />}
        {tab === 'deliveries' && <DeliveriesTab S={S} onScan={() => { setTab('scan'); setScanOpen(true); }} />}
        {tab === 'profile' && <ProfileTab S={S} />}
      </main>
      <nav className="courier-tabbar" aria-label="Courier navigation">
        {tabs.map(([key, icon, label]) => (
          <button key={key} type="button" className={`courier-tab${tab === key ? ' active' : ''}`}
            data-testid={`courier-tab-${key}`} aria-current={tab === key ? 'page' : undefined} onClick={() => setTab(key)}>
            <span aria-hidden="true">{icon}</span>{label}
          </button>
        ))}
      </nav>
    </div>
  );
}
