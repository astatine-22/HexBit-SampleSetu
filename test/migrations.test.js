// Stage 14 — migrations idempotency, indexes, and production static serving.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPool, createServer } from '../server/index.js';
import { migrate, MIGRATIONS_DIR } from '../server/migrate.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# migrations tests SKIPPED: ${e.message}`); }
});
after(async () => { await pool?.end(); });
const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };

test('migrate.js is idempotent: each version recorded exactly once, indexes present', async (t) => {
  if (!guard(t)) return;
  const logs = [];
  const first = await migrate(pool, { log: m => logs.push(m) });
  const second = await migrate(pool, { log: m => logs.push(m) });

  // At least the two committed migrations exist.
  assert.ok(second.skipped.includes('001_initial_schema'), JSON.stringify(second));
  assert.ok(second.skipped.includes('002_indexes_and_ops'), JSON.stringify(second));
  assert.equal(second.applied.length, 0, 'second run must apply nothing');

  const rows = (await pool.query('SELECT version, count(*)::int AS n FROM schema_migrations GROUP BY version')).rows;
  for (const r of rows) assert.equal(r.n, 1, `version ${r.version} recorded exactly once`);
  assert.ok(rows.some(r => r.version === '001_initial_schema'));
  assert.ok(rows.some(r => r.version === '002_indexes_and_ops'));
  void first;

  const idx = (await pool.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1::text[])`,
    [['idx_specimens_status_dispatched', 'idx_custody_events_specimen_seq']])).rows.map(r => r.indexname);
  assert.ok(idx.includes('idx_specimens_status_dispatched'), JSON.stringify(idx));
  assert.ok(idx.includes('idx_custody_events_specimen_seq'));
});

test('migrate.js applies a fresh directory in sorted order and rolls back a bad migration', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sample_setu_mig_'));
  const tmpPool = createPool(URL_DB);
  try {
    await tmpPool.query('DROP TABLE IF EXISTS mig_probe');
    await tmpPool.query('DELETE FROM schema_migrations WHERE version LIKE $1', ['9%']);
    await writeFile(path.join(dir, '900_probe_a.sql'), 'CREATE TABLE mig_probe (id INT);');
    await writeFile(path.join(dir, '901_probe_b.sql'), 'ALTER TABLE mig_probe ADD COLUMN note TEXT;');
    const r1 = await migrate(tmpPool, { dir, log: () => {} });
    assert.deepEqual(r1.applied, ['900_probe_a', '901_probe_b']);
    const r2 = await migrate(tmpPool, { dir, log: () => {} });
    assert.deepEqual(r2.applied, []);
    const cols = (await tmpPool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name='mig_probe' ORDER BY column_name`)).rows.map(r => r.column_name);
    assert.deepEqual(cols, ['id', 'note']);

    // A failing migration must roll back its own transaction and not be recorded.
    const badDir = await mkdtemp(path.join(tmpdir(), 'sample_setu_bad_'));
    await writeFile(path.join(badDir, '902_bad.sql'), 'CREATE TABLE mig_bad (id INT); SELECT 1/0;');
    await assert.rejects(() => migrate(tmpPool, { dir: badDir, log: () => {} }), /migration 902_bad failed/);
    const recorded = (await tmpPool.query(`SELECT 1 FROM schema_migrations WHERE version='902_bad'`)).rowCount;
    assert.equal(recorded, 0, 'failed migration must not be recorded');
    const badTable = (await tmpPool.query(`SELECT to_regclass('public.mig_bad') AS t`)).rows[0].t;
    assert.equal(badTable, null, 'failed migration must roll back its DDL');
  } finally {
    await tmpPool.query('DROP TABLE IF EXISTS mig_probe, mig_bad');
    await tmpPool.query('DELETE FROM schema_migrations WHERE version LIKE $1', ['9%']);
    await tmpPool.end();
  }
});

test('server serves dist/index.html with SPA fallback, keeping API routes intact', async () => {
  // Build a throwaway dist/ so the test does not depend on a prior npm run build.
  const dist = await mkdtemp(path.join(tmpdir(), 'sample_setu_dist_'));
  await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>sample_setu-dist</title><div id="root">DIST</div>');
  await mkdir(path.join(dist, 'assets'), { recursive: true });
  await writeFile(path.join(dist, 'assets', 'app-12345678.js'), 'console.log("hashed-asset");');
  process.env.DIST_DIR = dist;

  const fakePool = {
    query: async (sql) => {
      if (String(sql).includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
  };
  const server = createServer(fakePool, { logSink: () => {} });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type'), /text\/html/);
    const body = await root.text();
    assert.match(body, /sample_setu-dist/);
    assert.equal(root.headers.get('x-content-type-options'), 'nosniff', 'security headers on static responses');

    const deep = await fetch(`${base}/dashboard/deep/link`);
    assert.equal(deep.status, 200);
    assert.match(await deep.text(), /sample_setu-dist/, 'SPA fallback serves index.html');

    const asset = await fetch(`${base}/assets/app-12345678.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
    assert.match(asset.headers.get('cache-control'), /immutable/);

    // API routes must still behave like API routes, not HTML.
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.match(health.headers.get('content-type'), /application\/json/);
    const missingApi = await fetch(`${base}/api/nope`);
    assert.equal(missingApi.status, 404);
    assert.match(missingApi.headers.get('content-type'), /application\/json/);

    // Path traversal is refused (no file outside dist).
    const trav = await fetch(`${base}/../package.json`);
    const travBody = await trav.text();
    assert.equal(/"name": "sample_setu"/.test(travBody) && trav.status === 200, false, 'must not leak repo files');
  } finally {
    server.close();
    delete process.env.DIST_DIR;
  }
});

test('committed migrations directory holds the baseline + index migration', async () => {
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir(MIGRATIONS_DIR)).filter(f => f.endsWith('.sql')).sort();
  assert.ok(files.includes('001_initial_schema.sql'), JSON.stringify(files));
  assert.ok(files.includes('002_indexes_and_ops.sql'));
  assert.ok(files.includes('003_invites.sql'));
  const { readFile } = await import('node:fs/promises');
  const base = await readFile(path.join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8');
  assert.match(base, /CREATE TABLE IF NOT EXISTS custody_events/);
  assert.match(base, /prevent_custody_event_mutation/);
  const idx = await readFile(path.join(MIGRATIONS_DIR, '002_indexes_and_ops.sql'), 'utf8');
  assert.match(idx, /idx_specimens_status_dispatched/);
  assert.match(idx, /idx_custody_events_specimen_seq/);
  const invites = await readFile(path.join(MIGRATIONS_DIR, '003_invites.sql'), 'utf8');
  assert.match(invites, /CREATE TABLE IF NOT EXISTS staff_invites/);
  assert.match(invites, /code_hash/);
});
