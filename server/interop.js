// FHIR R4 DiagnosticReport builder + LIMS export dispatch.
// Hard gate lives in index.js (409 unless AUTHORISED); this module only
// builds/records/dispatches for specimens already proven AUTHORISED.
import { lookupTestRule, sensitiveCategoryFor } from '../src/lib/domain.js';
import referenceCatalog from '../src/lib/referenceCatalog.json' with { type: 'json' };

/** First real LOINC code in the catalog cell ("57021-8", "647-8 (ZN)", …).
 *  Placeholder/annotation cells fall back to the generic laboratory panel. */
function loincCodeFor(rule) {
  const raw = String(rule?.loinc_code || '').trim();
  const match = raw.match(/\b\d{3,5}-\d\b/);
  return match ? match[0] : '11502-2';
}
function notifiableProgramFor(rule) {
  if (rule?.notifiable_disease_flag !== true) return null;
  const name = String(rule?.test_name || '');
  const category = sensitiveCategoryFor(rule?.test_id || name);
  if (category === 'HIV' || /hiv/i.test(name)) return 'NACO';
  if (/tuber|\btb\b|sputum afb|cbnaat|mycobact/i.test(name)) return 'Nikshay / NTEP';
  if (/malaria|dengue|chikungunya|leishman|filaria|encephalitis|zika|yellow fever/i.test(name)) return 'NCVBDC';
  return 'IDSP';
}
function codeFor(testType) {
  const rule = lookupTestRule(testType);
  return {
    code: loincCodeFor(rule),
    display: rule?.test_name || testType || 'Laboratory study',
    rule,
    sensitiveCategory: sensitiveCategoryFor(rule?.test_id || testType),
    notifiableProgram: notifiableProgramFor(rule),
  };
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
  const { code, display, sensitiveCategory, notifiableProgram } = codeFor(testType);
  const resultText = locked?.payload_json?.result ?? null;
  const resultHash = locked?.payload_json?.result_hash ?? null;

  const extension = [];
  if (resultHash) {
    extension.push({
      url: 'https://sample-setu.example/fhir/StructureDefinition/result-lock-hash',
      valueString: resultHash,
    });
  }
  extension.push({
    url: 'https://sample-setu.example/fhir/StructureDefinition/catalog-version',
    valueString: referenceCatalog.catalogVersion,
  });
  if (notifiableProgram) {
    extension.push({
      url: 'https://sample-setu.example/fhir/StructureDefinition/notifiable-program',
      valueString: notifiableProgram,
    });
  }
  if (sensitiveCategory) {
    extension.push({
      url: 'https://sample-setu.example/fhir/StructureDefinition/sensitive-category',
      valueString: sensitiveCategory,
    });
  }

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
    extension,
  };
  return { report, proj, patCode, testType };
}

import { computeBackoffMs, MAX_RETRIES } from './notify.js';

async function dispatchToLims(targetUrl, fhir, exportId) {
  if (!targetUrl) return `local-lims-${exportId}`; // LOCAL_LIMS simulator
  const resp = await fetch(targetUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/fhir+json' },
    body: JSON.stringify(fhir),
  });
  if (!resp.ok) throw new Error(`LIMS HTTP ${resp.status}`);
  return `lims-${exportId}`;
}

/** Retry PENDING/FAILED LIMS exports whose backoff elapsed; DEAD_LETTER at maxRetries. */
export async function dispatchLimsExports(client, opts = {}) {
  const { maxRetries = MAX_RETRIES, now = () => Date.now(), baseMs = 5000, limit = 50, dispatchFn } = opts;
  const nowIso = new Date(now()).toISOString();
  const { rows } = await client.query(
    `SELECT * FROM lims_exports WHERE status IN ('PENDING','FAILED','QUEUED') AND next_retry_at <= $1
     ORDER BY export_id ASC LIMIT $2`, [nowIso, limit]);
  let sent = 0, failed = 0, deadLettered = 0;
  for (const row of rows) {
    try {
      const ref = await (dispatchFn || ((r) => dispatchToLims(r.target_url, r.payload_json, r.export_id)))(row);
      await client.query(
        `UPDATE lims_exports SET status='SENT', last_error=NULL WHERE export_id=$1`, [row.export_id]);
      sent++; void ref;
    } catch (e) {
      const retryCount = (row.retry_count || 0) + 1;
      const err = String(e?.message || 'lims dispatch failed').slice(0, 500);
      if (retryCount >= maxRetries) {
        await client.query(`UPDATE lims_exports SET status='DEAD_LETTER', retry_count=$1, last_error=$2 WHERE export_id=$3`,
          [retryCount, err, row.export_id]);
        deadLettered++;
      } else {
        const backoff = computeBackoffMs(retryCount - 1, baseMs);
        await client.query(
          `UPDATE lims_exports SET status='FAILED', retry_count=$1, last_error=$2,
             next_retry_at = $3::timestamptz + ($4::int * INTERVAL '1 millisecond') WHERE export_id=$5`,
          [retryCount, err, nowIso, backoff, row.export_id]);
        failed++;
      }
    }
  }
  return { attempted: rows.length, sent, failed, deadLettered };
}

/** Record export + dispatch. LOCAL_LIMS simulator when LIMS_WEBHOOK_URL unset. */
export async function recordAndDispatchExport(pool, specimenId, fhir) {
  const targetUrl = process.env.LIMS_WEBHOOK_URL || null;
  const ins = await pool.query(
    `INSERT INTO lims_exports (specimen_id, format, payload_json, status, target_url)
     VALUES ($1,'FHIR_R4',$2,'PENDING',$3) RETURNING export_id`,
    [specimenId, fhir, targetUrl]);
  const exportId = ins.rows[0].export_id;
  let status = 'SENT', ref = null, err = null;
  try { ref = await dispatchToLims(targetUrl, fhir, exportId); }
  catch (e) {
    status = 'FAILED'; err = String(e?.message || 'dispatch failed').slice(0, 500);
    await pool.query(
      `UPDATE lims_exports SET status=$1, retry_count=1, last_error=$2,
         next_retry_at = NOW() + ($3::int * INTERVAL '1 millisecond') WHERE export_id=$4`,
      [status, err, computeBackoffMs(0), exportId]);
  }
  if (status === 'SENT') await pool.query('UPDATE lims_exports SET status=$1 WHERE export_id=$2', [status, exportId]);
  return { export_id: exportId, status, provider_ref: ref, target_url: targetUrl || 'LOCAL_LIMS' };
}
