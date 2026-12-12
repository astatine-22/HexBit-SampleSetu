import React, { useState } from 'react';
import { Logo } from './art.jsx';
import { useStore } from '../lib/store.jsx';
import { useI18n, LangSwitcher, useDateFmt } from '../lib/i18n.jsx';
import * as D from '../lib/domain.js';
import referenceCatalog from '../lib/referenceCatalog.json' with { type: 'json' };

function TrackResult({ out }) {
  const { t } = useI18n();
  const fmt = useDateFmt();
  if (!out) return <div className="portal-track-hint">{t('landing.track.hint')}</div>;
  if (!out.found) return <div className="msg err" data-testid="portal-track-result">{out.reason}</div>;
  if (out.authorised) {
    return (
      <div className="portal-track-result ok" data-testid="portal-track-result">
        <strong>{t('landing.track.authorisedFor', { id: out.specimen.id })}</strong>
        <p><strong>{out.specimen.testType}</strong> · {out.specimen.phc}</p>
        <p className="portal-result-text">{out.report?.result_text ?? out.specimen.result}</p>
        <span className="small muted">{t('landing.track.authorisedAt', { date: out.specimen.authorisedAt ? fmt(out.specimen.authorisedAt) : fmt(out.report?.authorised_at) })}</span>
      </div>
    );
  }
  return (
    <div className="portal-track-result info" data-testid="portal-track-result">
      <strong>{t('landing.track.noReportYet')}</strong>
      <p>{out.reason}</p>
      <span className="small muted">{t('landing.track.statusLine', {
        status: t(`status.${out.specimen?.status}`, null, out.specimen?.status?.replace(/_/g, ' ') || t('landing.track.unavailable')),
      })}</span>
    </div>
  );
}

export default function Landing({ goDemo }) {
  const S = useStore();
  const { t } = useI18n();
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
          <nav className="portal-nav" aria-label={t('landing.nav.sections')}>
            <a href="#track">{t('landing.nav.track')}</a>
            <a href="#tests">{t('landing.nav.directory')}</a>
            <button type="button" data-testid="portal-staff-signin-nav" onClick={() => goDemo('staff')}>{t('landing.nav.signin')}</button>
          </nav>
          <LangSwitcher className="portal-lang" />
          <button className="btn btn-teal btn-sm portal-register" data-testid="portal-register" onClick={() => goDemo('register')}>{t('landing.registerFacility')}</button>
        </div>
      </header>

      <main id="top">
        <section className="portal-hero">
          <div className="portal-hero-copy">
            <span className="pill">{t('landing.hero.pill')}</span>
            <h1>{t('landing.hero.title')}</h1>
            <p>{t('landing.hero.sub')}</p>
            <div className="portal-actions">
              <button className="btn btn-teal" data-testid="portal-staff-signin" onClick={() => goDemo('staff')}>{t('landing.hero.signin')}</button>
              <button className="btn portal-outline" data-testid="portal-register-hero" onClick={() => goDemo('register')}>{t('landing.registerFacility')}</button>
            </div>
            <ul className="portal-points">
              <li>{t('landing.points.offline')}</li>
              <li>{t('landing.points.scoped')}</li>
              <li>{t('landing.points.pseudonymised')} <span className="hash-mono">PAT-…</span> {t('landing.points.tokensOnTube')}</li>
            </ul>
          </div>

          <form className="portal-track-card" id="track" data-testid="portal-track-form" onSubmit={track}>
            <div className="portal-card-head">
              <span className="pill">{t('landing.track.pill')}</span>
              <h2>{t('landing.track.title')}</h2>
              <p>{t('landing.track.sub')}</p>
            </div>
            <label className="field"><span>{t('landing.track.barcode')}</span>
              <input data-testid="portal-track-barcode" value={pv.id} onChange={e => setPv({ ...pv, id:e.target.value })} placeholder="e.g. BC-00408" required /></label>
            <label className="field"><span>{t('landing.track.token')}</span>
              <input data-testid="portal-track-code" value={pv.code} onChange={e => setPv({ ...pv, code:e.target.value })} placeholder="e.g. PAT-2214" required /></label>
            <div className="portal-track-steps" aria-hidden="true">
              <span>1. Collect</span><span>→</span><span>2. Custody Handoff</span><span>→</span><span>3. Lab Report</span>
            </div>
            <button className="btn btn-teal" type="submit" data-testid="portal-track-submit" disabled={pvBusy}>{pvBusy ? t('common.checking') : t('landing.track.check')}</button>
            <TrackResult out={pvOut} />
          </form>
        </section>

        <section className="portal-section" id="tests">
          <div className="portal-section-head">
            <span className="pill">{t('landing.tests.pill')}</span>
            <h2>{t('landing.tests.title')}</h2>
            <p>{t('landing.tests.sub')}</p>
          </div>
          <div className="portal-info-strip">
            <div><strong>{tests.length}</strong><span>{t('landing.tests.catalogTests')}</span></div>
            <div><strong>{disciplines.size}</strong><span>{t('landing.tests.disciplines')}</span></div>
            <div><strong>{facilities.length}</strong><span>{t('landing.tests.facilities')}</span></div>
          </div>
          <div className="portal-test-grid">
            {examples.map(tst => {
              const w = D.tempWindowFor(tst.test_id);
              const tempLabel = w.minC < 0 || w.maxC < 0 ? `${w.minC} to ${w.maxC}°C` : `${w.minC}–${w.maxC}°C`;
              return (
                <article className="portal-test-card" key={tst.test_id}>
                  <span className="portal-test-category">{tst.discipline} · {tst.specimen_type}</span>
                  <h3>{tst.test_name}</h3>
                  <div className="portal-test-meta">
                    <span>{tempLabel}</span>
                    <span>{w.doNotRefrigerate ? t('landing.tests.doNotRefrigerate') : w.allowColdBox ? t('landing.tests.coldBox') : t('landing.tests.controlled')}</span>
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
            <span>{t('landing.hero.title')}</span>
          </div>
          <p>{t('landing.footer.dpdp')} <span className="hash-mono">PAT-xxxx</span> {t('landing.footer.dpdpTokens')}</p>
          <span className="small muted">{t('landing.footer.audience')}</span>
        </div>
      </footer>
    </div>
  );
}
