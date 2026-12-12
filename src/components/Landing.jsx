import React, { useState } from 'react';
import { Logo } from './art.jsx';
import { useStore } from '../lib/store.jsx';
import * as D from '../lib/domain.js';
import referenceCatalog from '../lib/referenceCatalog.json' with { type: 'json' };

const fmt = ts => ts ? new Date(ts).toLocaleString(undefined, { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' }) : '—';

function TrackResult({ out }) {
  if (!out) return <div className="portal-track-hint">Enter the barcode printed on the tube and the patient token.</div>;
  if (!out.found) return <div className="msg err" data-testid="portal-track-result">{out.reason}</div>;
  if (out.authorised) {
    return (
      <div className="portal-track-result ok" data-testid="portal-track-result">
        <strong>✓ Authorised report found for {out.specimen.id}</strong>
        <p><strong>{out.specimen.testType}</strong> · {out.specimen.phc}</p>
        <p className="portal-result-text">{out.report?.result_text ?? out.specimen.result}</p>
        <span className="small muted">Authorised {out.specimen.authorisedAt ? fmt(out.specimen.authorisedAt) : fmt(out.report?.authorised_at)}</span>
      </div>
    );
  }
  return (
    <div className="portal-track-result info" data-testid="portal-track-result">
      <strong>No authorised report yet</strong>
      <p>{out.reason}</p>
      <span className="small muted">Status: {out.specimen?.status?.replace(/_/g, ' ') || 'unavailable'}. A rejected barcode can never produce a report.</span>
    </div>
  );
}

export default function Landing({ goDemo }) {
  const S = useStore();
  const [pv, setPv] = useState({ id: '', code: '' });
  const [pvOut, setPvOut] = useState(null);
  const [pvBusy, setPvBusy] = useState(false);
  const tests = referenceCatalog.tests || [];
  const disciplines = new Set(tests.map(t => t.discipline).filter(Boolean));
  const facilities = referenceCatalog.facilities || [];
  const examples = ['Blood Culture and Sensitivity', 'HIV-1 Early Infant Diagnosis (DBS)', 'Prothrombin Time and INR']
    .map(name => D.lookupTestRule(name))
    .filter(Boolean);

  const track = async e => {
    e.preventDefault();
    setPvBusy(true);
    try {
      const local = D.patientLookup(S.state, pv.id, pv.code);
      const remote = await S.patientLookupRemote(pv.id, pv.code);
      if (remote && !remote.notFound) {
        setPvOut({
          found: true, authorised: remote.released,
          specimen: local.specimen || { id: remote.specimen_id },
          reason: remote.message, report: remote.report,
        });
      } else setPvOut(local);
    } finally { setPvBusy(false); }
  };

  return (
    <div className="portal">
      <header className="portal-header">
        <div className="inner">
          <a className="brand" href="#top" aria-label="sample_setu home"><Logo/> sample_setu</a>
          <nav className="portal-nav" aria-label="Portal sections">
            <a href="#track">Track Sample</a>
            <a href="#tests">Test Directory</a>
            <button type="button" data-testid="portal-staff-signin-nav" onClick={() => goDemo('staff')}>PHC / Lab Sign In</button>
          </nav>
          <button className="btn btn-teal btn-sm portal-register" data-testid="portal-register" onClick={() => goDemo('register')}>Register Facility</button>
        </div>
      </header>

      <main id="top">
        <section className="portal-hero">
          <div className="portal-hero-copy">
            <span className="pill">Public Health Diagnostic Network</span>
            <h1>Diagnostic Sample Custody &amp; Lab Reporting Portal</h1>
            <p>For Primary Health Centres, couriers and diagnostic laboratories — collect, hand off, receive and report samples with one clear custody trail.</p>
            <div className="portal-actions">
              <button className="btn btn-teal" data-testid="portal-staff-signin" onClick={() => goDemo('staff')}>Staff Sign In</button>
              <button className="btn portal-outline" data-testid="portal-register-hero" onClick={() => goDemo('register')}>Register Facility</button>
            </div>
            <ul className="portal-points">
              <li>Offline collection and handoff for PHCs</li>
              <li>Facility-scoped access for labs and district teams</li>
              <li>Pseudonymised <span className="hash-mono">PAT-…</span> tokens on every tube</li>
            </ul>
          </div>

          <form className="portal-track-card" id="track" data-testid="portal-track-form" onSubmit={track}>
            <div className="portal-card-head">
              <span className="pill">Public service</span>
              <h2>Track Your Sample</h2>
              <p>Enter the barcode on the tube and the patient token. No password is needed.</p>
            </div>
            <label className="field"><span>Specimen barcode</span>
              <input data-testid="portal-track-barcode" value={pv.id} onChange={e => setPv({ ...pv, id:e.target.value })} placeholder="e.g. BC-00408" required /></label>
            <label className="field"><span>Patient token</span>
              <input data-testid="portal-track-code" value={pv.code} onChange={e => setPv({ ...pv, code:e.target.value })} placeholder="e.g. PAT-2214" required /></label>
            <div className="portal-track-steps" aria-hidden="true">
              <span>1. Collect</span><span>→</span><span>2. Custody Handoff</span><span>→</span><span>3. Lab Report</span>
            </div>
            <button className="btn btn-teal" type="submit" data-testid="portal-track-submit" disabled={pvBusy}>{pvBusy ? 'Checking…' : 'Check status'}</button>
            <TrackResult out={pvOut} />
          </form>
        </section>

        <section className="portal-section" id="tests">
          <div className="portal-section-head">
            <span className="pill">Reference directory</span>
            <h2>Supported Diagnostic Tests &amp; Handling Rules</h2>
            <p>Reference data currently loaded into the portal catalog.</p>
          </div>
          <div className="portal-info-strip">
            <div><strong>{tests.length}</strong><span>Catalog tests</span></div>
            <div><strong>{disciplines.size}</strong><span>Disciplines</span></div>
            <div><strong>{facilities.length}</strong><span>Registered facilities</span></div>
          </div>
          <div className="portal-test-grid">
            {examples.map(t => {
              const w = D.tempWindowFor(t.test_id);
              const tempLabel = w.minC < 0 || w.maxC < 0 ? `${w.minC} to ${w.maxC}°C` : `${w.minC}–${w.maxC}°C`;
              return (
                <article className="portal-test-card" key={t.test_id}>
                  <span className="portal-test-category">{t.discipline} · {t.specimen_type}</span>
                  <h3>{t.test_name}</h3>
                  <div className="portal-test-meta">
                    <span>{tempLabel}</span>
                    <span>{w.doNotRefrigerate ? 'Do not refrigerate' : w.allowColdBox ? 'Cold box suitable' : 'Controlled transport'}</span>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      </main>

      <footer className="portal-footer">
        <div className="inner">
          <div className="portal-footer-brand">
            <span className="brand" style={{ fontSize: 16 }}><Logo size={22}/> sample_setu</span>
            <span>Diagnostic Sample Custody &amp; Lab Reporting Portal</span>
          </div>
          <p>India DPDP Act: patient identity is encrypted at rest with AES-256-GCM; specimen labels and reports use pseudonymised <span className="hash-mono">PAT-xxxx</span> tokens.</p>
          <span className="small muted">For authorised public-health staff and patients.</span>
        </div>
      </footer>
    </div>
  );
}
