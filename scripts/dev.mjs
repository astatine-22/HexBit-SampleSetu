// Unified dev launcher: prepares Postgres (migrate + idempotent seed if reachable)
// and runs the API server (8787) alongside Vite (5173) with clean shutdown.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool } from '../server/index.js';
import { migrate } from '../server/migrate.js';
import { seedUsers, seedPatients } from '../server/seed.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function prepareDatabase() {
  const pool = createPool();
  try {
    await pool.query('SELECT 1');
    const mig = await migrate(pool);
    const seeded = await seedUsers(pool);
    const patients = await seedPatients(pool);
    console.log(`[dev] Postgres ready — migrations applied: ${mig.applied.length}, skipped: ${mig.skipped.length}; seeded new users: ${seeded}; reference patients: ${patients}`);
  } catch (err) {
    console.warn(`[dev] WARNING: Postgres on 5433 is unreachable (${err.message}). Continuing — frontend will use offline fallback until Postgres is up.`);
  } finally {
    await pool.end().catch(() => {});
  }
}

await prepareDatabase();

// LAN-visible API for physical Android phones on the same Wi-Fi. The
// standalone `node server/index.js` keeps its safe 127.0.0.1 default.
function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(Boolean)
    .filter(i => i.family === 'IPv4' && !i.internal)
    .map(i => i.address);
}
const serverEnv = {
  ...process.env,
  HOST: process.env.HOST ?? '0.0.0.0',
  // Local dev runner: registration should demo the immediate account-created
  // popup. Standalone/production `node server/index.js` keeps the secure false default.
  AUTO_APPROVE_FACILITIES: process.env.AUTO_APPROVE_FACILITIES ?? 'true',
};
for (const ip of lanAddresses()) {
  console.log(`[dev] Android Server URL: http://${ip}:8787`);
}

const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const viteCmd = existsSync(viteBin) ? process.execPath : 'npx';
const viteArgs = existsSync(viteBin)
  ? [viteBin, '--host', '127.0.0.1']
  : ['vite', '--host', '127.0.0.1'];

const children = [
  // --env-file-if-exists: load .env (CHATBOT_API_KEY, secrets) when present, no error otherwise.
  spawn(process.execPath, ['--env-file-if-exists=.env', path.join(ROOT, 'server', 'index.js')], { cwd: ROOT, stdio: 'inherit', env: serverEnv }),
  spawn(viteCmd, viteArgs, { cwd: ROOT, stdio: 'inherit' }),
];

let shuttingDown = false;
function shutdown(signal = 'SIGTERM', code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      try { child.kill(signal); } catch {}
    }
  }
  setTimeout(() => process.exit(code), 150).unref();
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

for (const child of children) {
  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      shutdown('SIGTERM', code ?? (signal ? 1 : 0));
    }
  });
}
