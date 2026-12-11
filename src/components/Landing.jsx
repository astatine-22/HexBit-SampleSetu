import React from 'react';
import { Logo, TubeArt, RealQR, IconScan, IconHandshake, IconLink, IconShield, IconCheck, IconThermo } from './art.jsx';
import { qrPayloadFor } from '../lib/codes.js';
import * as Domain from '../lib/domain.js';
import { ROLES, TEMP_MIN, TEMP_MAX } from '../lib/domain.js';
import { useStore } from '../lib/store.jsx';

const FEATURES = [
  { icon: <IconScan/>, title: '1. Permanent 1D Barcode', text: 'Tamper-evident tube labels generated at collection point' },
  { icon: <IconHandshake/>, title: '2. QR + Offline OTP Handoff', text: 'Two-party offline cryptographic OTP verification' },
  { icon: <IconLink/>, title: '3. Hash-Chained Offline Sync', text: 'Cryptographic ledger syncing automatically when online' },
  { icon: <IconShield/>, title: '4. Locked Report Authorisation', text: 'External lab results locked and pathologist-authorised, never edited after release' },
];

const ROLE_CARDS = [
  ['$collector','Collector','Field','Pre-seal volume + cold-pack check at the PHC, affixes the 1D barcode, issues the handoff TOTP.'],
  ['$courier','Courier','Field','Accepts custody with TOTP, records transit temperatures and delays/breaches on the PHC→External Lab route.'],
  ['$labtech','Lab Technician','Verification','Receives with TOTP, QC-accepts or rejects with reason, enters and LOCKS the result. Cannot authorise.'],
  ['$pathologist','Authorising Pathologist','Verification','Separate final sign-off: only role that can authorise a locked report. Blocked automatically on QC rejection, excursion or broken seal.'],
  ['$supervisor','Supervising Clinician / MO','Oversight','Views the verifiable journey + exception queue; orders recollection (new tube) or reassignment to another lab/courier.'],
  ['$auditor','District Admin / Auditor','Oversight','Systemic SLA & rejection metrics, hash-chain verification, watches for ghost reports.'],
];

export default function Landing({ goDemo }) {
  const { state } = useStore();
  const pending = state.ledger.filter(e => e.sync === 'pending').length;
  return (
    <div>
      <header className="site-header">
        <div className="inner">
          <a className="brand" href="#"><Logo/> sample_setu</a>
          <nav className="nav">
            <a href="#how">How It Works</a><a href="#chain">Offline Chain</a><a href="#roles">Roles</a><a href="#demo">Live Demo</a>
          </nav>
          <button className="btn btn-teal btn-sm" style={{marginLeft:'auto',padding:'11px 20px'}} onClick={goDemo}>Launch Dashboard</button>
        </div>
      </header>

      <main>
        <section className="hero">
          <div>
            <span className="pill">Rural India · Public Health Diagnostics</span>
            <h1>Every Specimen Verified.<br/>Zero Ghost Reports.</h1>
            <p className="sub">From PHC to courier to external lab: accurate reports back to the patient in 24–48 hours instead of 15-day delays, with offline-first hash-chained custody.</p>
            <div className="hero-ctas">
              <button className="btn btn-teal" onClick={goDemo}>Open Live Demo</button>
              <a className="btn btn-outline" href="#architecture">View Architecture</a>
            </div>
            <p className="small muted" style={{marginTop:16}}>
              Live state right now: {state.specimens.length} specimens · {state.ledger.length} chained events · {pending} pending sync · {state.ghostAttempts} ghost attempts blocked.
            </p>
          </div>
          <div className="specimen-card" aria-label="Verified specimen BC-00412 example">
            <TubeArt id="BC-00412"/>
            <div className="specimen-side">
              <div className="qr-box"><RealQR payload={qrPayloadFor({ id:'BC-00412', patCode:'PAT-2214', stage:1, counter:Domain.totpCounter(), prevHash: state.ledger.length ? state.ledger[state.ledger.length-1].hash : Domain.GENESIS })} size={96} label="Scannable handoff QR for specimen BC-00412"/></div>
              <div className="otp-big">482&nbsp;915</div>
              <span className="verified-pill"><IconCheck size={17}/> 2-Party Handoff Verified</span>
              <span className="coldline">Cold-chain: 4.2°C &nbsp;•&nbsp; Status: Synced</span>
            </div>
          </div>
        </section>

        <section className="features" id="how">
          {FEATURES.map(f => (
            <article className="fcard" key={f.title}>{f.icon}<h3>{f.title}</h3><p>{f.text}</p></article>
          ))}
        </section>

        <section className="section" style={{paddingTop:36}}>
          <div className="compare-strip">
            <div className="compare-col bad">
              <h3>🗒 Rural PHC reality today</h3>
              <ul>
                <li>Reports take 15 days or more — patients make repeat trips or give up</li>
                <li>Paper registers: “dispatched” at the PHC, never acknowledged at the lab</li>
                <li>Inadequate volumes &amp; warm cold-boxes discovered only after transport</li>
                <li>Rejected samples quietly shown as “completed / tested”</li>
              </ul>
            </div>
            <div className="compare-arrow" aria-hidden>→</div>
            <div className="compare-col good">
              <h3>✓ sample_setu — verifiable custody</h3>
              <ul>
                <li>Every transfer proven in person: signed QR + expiring TOTP — GPS alone proves nothing</li>
                <li>Pre-seal volume &amp; 2–8°C cold-chain checks before the journey starts</li>
                <li>One hash-chained ledger reconciles offline events by chain order, not clock time</li>
                <li>Accurate report back to the patient in 24–48 hours — or an honest “not yet”</li>
                <li>REJECTED is structurally locked — no report can ever be faked into existence</li>
              </ul>
            </div>
          </div>
        </section>

        <section className="section">
          <h2>How it works — PHC to authorised report</h2>
          <p className="lede">One tube, one barcode, one unbroken chain of custody. Every step works with the network cable pulled out; everything reconciles when connectivity returns.</p>
          <div className="grid3 steps-grid">
            <div className="panel"><span className="step-num">1</span><h3>Collect at the PHC</h3><p>A permanent 1D barcode (<span className="hash-mono">BC-00412</span>) is generated at the bedside and affixed to the tamper-evident tube. The patient is referenced by pseudonymised code only — no names on labels. Packing temperature is recorded immediately.</p></div>
            <div className="panel"><span className="step-num">2</span><h3>Hand off, two-party verified</h3><p>The collector issues a 6-digit TOTP (HMAC, 30-second window); the courier's device recomputes the same code locally from the shared route key — no internet, no SMS. The code travels by voice and expires; a wrong or expired code is refused and logged. GPS never substitutes for this proof.</p></div>
            <div className="panel"><span className="step-num">3</span><h3>Transit under cold chain</h3><p>Each reading must stay within {TEMP_MIN}–{TEMP_MAX}°C. One excursion (a box left in the sun at 11.3°C on the demo route) flags the specimen permanently: it can be quarantined for recollection, never quietly authorised.</p></div>
            <div className="panel"><span className="step-num">4</span><h3>Receive, QC &amp; lock the result at the external lab</h3><p>The external lab repeats the TOTP handoff, then QC-checks volume, seal and temperatures: <strong>accept</strong> for testing, or <strong>reject with a coded reason</strong> — a rejected barcode is terminal and can never read as “completed”. Accepted results are locked into the chain; editing one later breaks verification at that exact sequence.</p></div>
            <div className="panel"><span className="step-num">5</span><h3>Authorise (only the pathologist)</h3><p>“Ghost reports” — results invented without a real specimen journey — are impossible by construction: no chain, no authorisation. Any other role attempting it is refused and counted.</p></div>
            <div className="panel"><span className="step-num">6</span><h3>Patient gets results in 24–48 hours</h3><p>Instead of the usual 15-day wait, the patient presents barcode + patient code and sees an accurate report within 24–48 hours of collection — <em>only</em> if it was authorised. Before that, the honest answer is “no authorised report exists yet.”</p></div>
          </div>
        </section>

        <section className="section" id="chain">
          <h2>The offline chain</h2>
          <p className="lede">Every custody event is a ledger entry whose hash covers the previous entry's hash. Alter any past record and every later link fails verification. Events made offline are marked <strong>pending</strong> and sync automatically when the device sees a network again.</p>
          <div className="panel">
            <div className="hash-mono">
              event₁ = SHA256( specimen · type · actor · ts · payload · <strong>GENESIS</strong> )<br/>
              event₂ = SHA256( specimen · type · actor · ts · payload · <strong>hash(event₁)</strong> )<br/>
              event₃ = SHA256( specimen · type · actor · ts · payload · <strong>hash(event₂)</strong> ) …
            </div>
            <p style={{marginTop:12}}>Head of your live ledger:{' '}
              <span className="hash-mono">{state.ledger.length ? state.ledger[state.ledger.length-1].hash : '—'}</span>
            </p>
            <button className="btn btn-teal btn-sm" onClick={goDemo}>Inspect the live ledger →</button>
          </div>
        </section>

        <section className="section" id="roles">
          <h2>Roles — strict separation of duties</h2>
          <p className="lede">Switch roles in the dashboard to feel the gates: the same device, six hats, and actions that are simply refused outside their role.</p>
          <div className="grid3">
            {ROLE_CARDS.map(([k,t,tier,d]) => (
              <div className="panel" key={t}>
                <div className="role-card-head"><h3>{ROLES[k.slice(1)].label.replace('Authorising ','')}</h3><span className={`tier-badge tier-${tier.toLowerCase()}`}>{tier}</span></div>
                <p>{d}</p>
              </div>
            ))}
            <div className="panel"><div className="role-card-head"><h3><IconThermo size={19}/> Cold chain, always</h3><span className="tier-badge tier-field">All roles</span></div><p>2–8°C refrigerated transport, recorded at packing, in transit and at receipt. Excursions are ledger events, not sticky notes.</p></div>
          </div>
        </section>

        <section className="section" id="architecture">
          <h2 id="demo">Architecture</h2>
          <p className="lede">Offline-first by design: the PHC device is the source of truth while disconnected; the district server only receives an already-verified chain.</p>
          <div className="panel">
            <div className="arch-flow">
              <span className="arch-node">PHC device<br/><span className="muted small">collect · barcode · OTP</span></span><span className="arch-arrow">→</span>
              <span className="arch-node">Courier<br/><span className="muted small">OTP accept · temp</span></span><span className="arch-arrow">→</span>
              <span className="arch-node">External Lab<br/><span className="muted small">OTP receive · lock result</span></span><span className="arch-arrow">→</span>
              <span className="arch-node">Pathologist<br/><span className="muted small">authorise</span></span><span className="arch-arrow">→</span>
              <span className="arch-node">Patient<br/><span className="muted small">24–48h report</span></span>
            </div>
            <p style={{marginTop:14}}>State persists on-device (<span className="hash-mono">localStorage</span>), so a dead battery or a tunnel on the route loses nothing. The QR on each tube carries <span className="hash-mono">specimenId · patientCode · testType · chainHead</span> for ground-truth checks at any desk.</p>
            <p className="small muted" style={{marginTop:10}}>India DPDP Act: patient PII is encrypted at rest with AES-256-GCM, and tubes carry only pseudonymised <span className="hash-mono">PAT-xxxx</span> labels.</p>
            <button className="btn btn-teal" onClick={goDemo}>Open Live Demo</button>
          </div>
        </section>
      </main>

      <footer>
        <div className="inner">
          <span className="brand" style={{fontSize:16}}><Logo size={22}/> sample_setu</span>
          <span>Theme 4 · Public Health Systems &amp; Diagnostic Assurance</span>
          <span>Demo data only — pseudonymised patient codes, no real patients.</span>
          <span>Journey for specimen BC-00408 in the dashboard tells the whole story end-to-end.</span>
          <span className="footer-links"><a href="#how">How It Works</a><a href="#chain">Offline Chain</a><a href="#roles">Roles</a><a href="#architecture">Architecture</a></span>
        </div>
      </footer>
    </div>
  );
}
