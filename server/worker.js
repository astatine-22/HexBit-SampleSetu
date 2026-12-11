// SLA & excursion background worker — plain Postgres + timers (no Redis/BullMQ).
// runSlaSweep is idempotent: UNIQUE(specimen_id, alert_type) dedupes alerts,
// and notifications are queued only for newly-created alerts.
import { raiseAlert, dispatchOutbox } from './notify.js';
import { dispatchLimsExports } from './interop.js';

export async function runSlaSweep(pool, { now = Date.now(), warnHours = 6, breachHours = 24 } = {}) {
  const client = await pool.connect();
  const out = { slaWarnings: 0, slaBreaches: 0, excursions: 0, qcRejected: 0, alertsCreated: 0, notificationsQueued: 0 };
  try {
    await client.query('BEGIN');
    const nowDate = new Date(now);

    // 1) SLA: WITH_COURIER specimens dispatched too long ago (dispatched_at
    //    from projection, falling back to the HANDOFF event device_ts).
    const courierRows = (await client.query(`
      SELECT p.specimen_id,
             COALESCE(p.dispatched_at, he.device_ts) AS dispatched_at
      FROM specimens p
      LEFT JOIN LATERAL (
        SELECT device_ts FROM custody_events
        WHERE specimen_id = p.specimen_id AND event_type = 'HANDOFF_TO_COURIER'
        ORDER BY seq DESC LIMIT 1
      ) he ON TRUE
      WHERE p.status = 'WITH_COURIER'`)).rows;
    for (const r of courierRows) {
      if (!r.dispatched_at) continue;
      const ageH = (nowDate - new Date(r.dispatched_at)) / 3600e3;
      if (ageH > warnHours) {
        const w = await raiseAlert(client, {
          specimenId: r.specimen_id, alertType: 'SLA_WARNING', severity: 'WARNING',
          message: `${r.specimen_id} with courier for ${ageH.toFixed(1)}h (> ${warnHours}h) — not yet acknowledged by lab`,
          body: `sample_setu SLA WARNING ${r.specimen_id}: in transit ${ageH.toFixed(1)}h, lab has not acknowledged receipt.`,
        });
        if (w.created) { out.slaWarnings++; out.alertsCreated++; out.notificationsQueued++; }
      }
      if (ageH > breachHours) {
        const b = await raiseAlert(client, {
          specimenId: r.specimen_id, alertType: 'SLA_BREACH', severity: 'CRITICAL',
          message: `${r.specimen_id} with courier for ${ageH.toFixed(1)}h (> ${breachHours}h SLA) — escalate & trace`,
          body: `sample_setu SLA BREACH ${r.specimen_id}: in transit ${ageH.toFixed(1)}h. Escalate with courier/lab now.`,
        });
        if (b.created) { out.slaBreaches++; out.alertsCreated++; out.notificationsQueued++; }
      }
    }

    // 2) Cold-chain excursions: TEMP_EXCURSION events, plus any TEMP_OK whose
    //    parsed reading falls outside 2–8°C (defence in depth).
    const excRows = (await client.query(`
      SELECT DISTINCT specimen_id FROM custody_events
      WHERE event_type = 'TEMP_EXCURSION'
         OR (event_type = 'TEMP_OK' AND (payload_json->>'text') ~ '^-?[0-9]+(\\.[0-9]+)?°C'
             AND ((payload_json->>'text') ~ '^(-?[0-9]+(\\.[0-9]+)?)°C')
             AND CAST(substring((payload_json->>'text') from '^(-?[0-9]+(\\.[0-9]+)?)°C') AS double precision) NOT BETWEEN 2 AND 8)`)).rows;
    for (const r of excRows) {
      const a = await raiseAlert(client, {
        specimenId: r.specimen_id, alertType: 'COLD_CHAIN_EXCURSION', severity: 'CRITICAL',
        message: `Cold-chain excursion recorded for ${r.specimen_id} (outside 2–8°C)`,
        body: `sample_setu ALERT ${r.specimen_id}: cold-chain excursion outside 2–8°C. Quarantine & recollect.`,
      });
      if (a.created) { out.excursions++; out.alertsCreated++; out.notificationsQueued++; }
    }

    // 3) QC rejections awaiting supervisor action.
    const rejRows = (await client.query(`SELECT specimen_id FROM specimens WHERE status='REJECTED'`)).rows;
    for (const r of rejRows) {
      const a = await raiseAlert(client, {
        specimenId: r.specimen_id, alertType: 'QC_REJECTED', severity: 'HIGH',
        message: `${r.specimen_id} rejected at lab QC — supervisor to order recollection`,
        body: `sample_setu ALERT ${r.specimen_id}: QC rejected. Order recollection / reassignment.`,
      });
      if (a.created) { out.qcRejected++; out.alertsCreated++; out.notificationsQueued++; }
    }

    // Retry any queued/failed notifications from earlier sweeps.
    const disp = await dispatchOutbox(client, { now: () => now }).catch(() => ({ attempted: 0, sent: 0, failed: 0 }));
    const limsDisp = await dispatchLimsExports(client, { now: () => now }).catch(() => ({ attempted: 0, sent: 0, failed: 0 }));
    await client.query('COMMIT');
    out.dispatched = disp.sent;
    out.limsRetried = limsDisp.attempted;
    out.limsSent = limsDisp.sent;
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

/** Periodic sweep timer (unref'd so it never keeps the process alive alone). */
export function startWorker(pool, { intervalMs = Number(process.env.WORKER_INTERVAL_MS || 60_000), ...sweepOpts } = {}) {
  const tick = () => {
    runSlaSweep(pool, sweepOpts).catch(e => console.error('[worker] sweep failed:', e.message));
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), timer };
}
