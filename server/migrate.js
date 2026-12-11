// Idempotent numbered migration runner (no dependencies beyond pg).
// Applies server/migrations/*.sql in sorted order, each inside a transaction,
// recording the version in schema_migrations. Re-running is a no-op.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createPool } from './index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.join(HERE, 'migrations');

export async function migrate(pool, { dir = MIGRATIONS_DIR, log = console.log } = {}) {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
  const applied = new Set((await pool.query('SELECT version FROM schema_migrations')).rows.map(r => r.version));
  const result = { applied: [], skipped: [], failed: null };

  for (const file of files) {
    const version = file.replace(/\.sql$/, '');
    if (applied.has(version)) { result.skipped.push(version); continue; }
    const sql = await readFile(path.join(dir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING', [version]);
      await client.query('COMMIT');
      result.applied.push(version);
      log(`[migrate] applied ${version}`);
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      result.failed = { version, error: e.message };
      log(`[migrate] FAILED ${version}: ${e.message}`);
      client.release();
      throw Object.assign(new Error(`migration ${version} failed: ${e.message}`), { result });
    } finally {
      try { client.release(); } catch {}
    }
  }
  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const pool = createPool();
  try {
    const r = await migrate(pool);
    console.log(`[migrate] done — applied ${r.applied.length}, skipped ${r.skipped.length}`);
  } catch (e) {
    console.error(`[migrate] fatal: ${e.message}`);
    process.exitCode = 1;
  } finally { await pool.end(); }
}
