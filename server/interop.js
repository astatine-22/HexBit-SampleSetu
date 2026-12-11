// FHIR R4 DiagnosticReport builder + LIMS export dispatch.
// Hard gate lives in index.js (409 unless AUTHORISED); this module only
// builds/records/dispatches for specimens already proven AUTHORISED.

const TEST_CODES = [
  [/Complete Blood Count/i, '58410-2', 'Complete blood count panel'],
  [/Malaria/i, '11502-2', 'Malaria smear study'],
  [/Sputum AFB/i, '11502-2', 'Acid fast bacilli sputum study'],
  [/Serum Biochemistry/i, '11502-2', 'Serum chemistry panel'],
  [/Dengue/i, '11502-2', 'Dengue NS1 antigen study'],
];
function codeFor(testType) {
  for (const [re, code, display] of TEST_CODES) if (re.test(testType || '')) return { code, display };
  return { code: '11502-2', display: testType || 'Laboratory study' };
}

export async function buildFhirReport(pool, specimenId) {
  const proj = (await pool.query('SELECT * FROM specimens WHERE specimen_id=$1', [specimenId])).rows[0];
  if (!proj) return null;
  const events = (await pool.query(
    `SELECT event_type, payload_json, actor_id, device_ts FROM custody_events WHERE specimen_id=$1 ORDER BY seq ASC`, [specimenId])).rows;
  const textOf = ev => ev?.payload_json?.text || '';
  const collected = events.find(e => e.event_type === 'COLLECTED');
  const locked = [...events].reverse().find(e => e.event_type === 'RESULT_LOCKED');
  const authorised = [...events].reverse().find(e => e.event_type === 'REPORT_AUTHORISED');
  const patCode = (textOf(collected).match(/patient\s+(PAT-[A-Z0-9-]+)/i)?.[1]) || 'UNKNOWN';
  const testType = (textOf(collected).split('·')[0] || '').trim() || 'Laboratory study';
  const { code, display } = codeFor(testType);
  const resultText = locked?.payload_json?.result ?? null;
  const resultHash = locked?.payload_json?.result_hash ?? null;

  const report = {
    resourceType: 'DiagnosticReport',
    id: specimenId,
    meta: { profile: ['http://hl7.org/fhir/R4/diagnosticreport'] },
    identifier: [
      { system: 'https://sample-setu.example/fhir/NamingSystem/specimen', value: specimenId },
      { system: 'https://sample-setu.example/fhir/NamingSystem/custody-head-hash', value: proj.last_event_hash },
    ],
    status: 'final',
    code: {
      coding: [{ system: 'http://loinc.org', code, display }],
      text: testType,
    },
    subject: {
      reference: `Patient/${patCode}`,
      identifier: { system: 'https://sample-setu.example/fhir/NamingSystem/patient-code', value: patCode },
    },
    specimen: [{ reference: `Specimen/${specimenId}`, identifier: { system: 'https://sample-setu.example/fhir/NamingSystem/specimen', value: specimenId } }],
    effectiveDateTime: authorised?.device_ts || locked?.device_ts || proj.updated_at,
    issued: authorised?.device_ts || proj.updated_at,
    performer: authorised ? [{ reference: `Practitioner/${authorised.actor_id}`, identifier: { value: authorised.actor_id } }] : [],
    conclusion: resultText,
    extension: resultHash ? [{
      url: 'https://sample-setu.example/fhir/StructureDefinition/result-lock-hash',
      valueString: resultHash,
    }] : [],
  };
  return { report, proj, patCode, testType };
}

/** Record export + dispatch. LOCAL_LIMS simulator when LIMS_WEBHOOK_URL unset. */
export async function recordAndDispatchExport(pool, specimenId, fhir) {
  const targetUrl = process.env.LIMS_WEBHOOK_URL || null;
  const ins = await pool.query(
    `INSERT INTO lims_exports (specimen_id, format, payload_json, status, target_url)
     VALUES ($1,'FHIR_R4',$2,'PENDING',$3) RETURNING export_id`,
    [specimenId, fhir, targetUrl]);
  const exportId = ins.rows[0].export_id;
  let status = 'SENT', ref = `local-lims-${exportId}`;
  if (targetUrl) {
    try {
      const resp = await fetch(targetUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/fhir+json' },
        body: JSON.stringify(fhir),
      });
      if (!resp.ok) throw new Error(`LIMS HTTP ${resp.status}`);
      status = 'SENT'; ref = `lims-${exportId}`;
    } catch { status = 'FAILED'; }
  }
  await pool.query('UPDATE lims_exports SET status=$1 WHERE export_id=$2', [status, exportId]);
  return { export_id: exportId, status, provider_ref: ref, target_url: targetUrl || 'LOCAL_LIMS' };
}
