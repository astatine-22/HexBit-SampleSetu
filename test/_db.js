// Shared test-database resolver. Local `npm test` uses sample_setu_test so it
// never truncates the live dev database. CI keeps using DATABASE_URL.
import pg from 'pg';
import { migrate } from '../server/migrate.js';

const LOCAL_TEST_URL = 'postgresql://sample_setu:sample_setu@127.0.0.1:5433/sample_setu_test';
let ensuredUrl = null;

export function testDbUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (process.env.CI === 'true' && process.env.DATABASE_URL) return process.env.DATABASE_URL;
  return LOCAL_TEST_URL;
}

export async function ensureTestDb() {
  if (ensuredUrl) return ensuredUrl;
  const url = testDbUrl();
  const isLocalDefault = !process.env.TEST_DATABASE_URL && !(process.env.CI === 'true' && process.env.DATABASE_URL);

  if (isLocalDefault) {
    const target = new URL(url);
    const dbName = decodeURIComponent(target.pathname.replace(/^\//, ''));
    const admin = new URL(url);
    admin.pathname = '/postgres';
    admin.search = '';
    const client = new pg.Client({ connectionString: admin.toString() });
    await client.connect();
    try {
      await client.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
    } catch (e) {
      if (e.code !== '42P04') throw e;
    } finally {
      await client.end().catch(() => {});
    }
  }

  const pool = new pg.Pool({ connectionString: url });
  try { await migrate(pool, { log: () => {} }); }
  finally { await pool.end().catch(() => {}); }
  ensuredUrl = url;
  return url;
}
