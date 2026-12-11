// Minimal in-process Prometheus metrics + live Postgres queue gauges.
// No prom-client: counters are a Map, exposition is hand-written text format.

export function createMetrics() {
  const counters = new Map();
  const inc = (name, labels = {}, by = 1) => {
    const key = `${name}${labelsKey(labels)}`;
    counters.set(key, (counters.get(key) || 0) + by);
  };
  const labelsKey = (labels) => {
    const keys = Object.keys(labels || {}).sort();
    if (!keys.length) return '';
    return '{' + keys.map(k => `${k}="${String(labels[k]).replace(/"/g, '\\"')}"`).join(',') + '}';
  };
  return {
    inc,
    get(name, labels = {}) { return counters.get(`${name}${labelsKey(labels)}`) || 0; },
    snapshot() { return Object.fromEntries(counters); },
    reset() { counters.clear(); },
  };
}

/** Queue depths from Postgres: notification_outbox + lims_exports grouped by status. */
export async function queueGauges(pool) {
  const outbox = (await pool.query(
    `SELECT status, count(*)::int AS n FROM notification_outbox GROUP BY status`)).rows;
  const lims = (await pool.query(
    `SELECT status, count(*)::int AS n FROM lims_exports GROUP BY status`)).rows;
  const toMap = rows => Object.fromEntries(rows.map(r => [r.status, r.n]));
  return { outbox: toMap(outbox), lims: toMap(lims) };
}

const STATUSES = ['QUEUED', 'FAILED', 'SENT', 'DEAD_LETTER'];

/** Prometheus text exposition (version 0.0.4). */
export function renderPrometheus({ counters, gauges, uptimeS }) {
  const lines = [];
  const emit = (name, help, type, samples) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
  };
  const counterSamples = Object.entries(counters).map(([k, v]) => {
    const i = k.indexOf('{');
    return i === -1 ? ['', v] : [k.slice(i), v];
  });
  // group by metric name
  const byName = new Map();
  for (const key of Object.keys(counters)) {
    const base = key.split('{')[0];
    if (!byName.has(base)) byName.set(base, []);
    const i = key.indexOf('{');
    byName.get(base).push([i === -1 ? '' : key.slice(i), counters[key]]);
  }
  for (const [name, samples] of byName) emit(name, `${name} counter`, 'counter', samples);
  if (!byName.has('sample_setu_build_info')) {
    emit('sample_setu_build_info', 'Build info', 'gauge', [['{service="sample_setu"}', 1]]);
  }
  emit('sample_setu_uptime_seconds', 'Process uptime', 'gauge', [['', uptimeS.toFixed(3)]]);
  for (const st of STATUSES) {
    emit('sample_setu_notification_outbox_queue_depth', 'notification_outbox rows by status', 'gauge',
      [[`{status="${st}"}`, gauges.outbox?.[st] || 0]]);
  }
  for (const st of STATUSES) {
    emit('sample_setu_lims_exports_queue_depth', 'lims_exports rows by status', 'gauge',
      [[`{status="${st}"}`, gauges.lims?.[st] || 0]]);
  }
  void counterSamples;
  return lines.join('\n') + '\n';
}
