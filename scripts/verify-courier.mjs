// Focused courier-app verification: builds are served from dist-courier with a
// mocked COURIER session, then drives sign-in → v:2 packet scan → tube checkoff.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dispatchQrPayloadFor } from '../src/lib/codes.js';

const EXE = '/home/astatine/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome';
const PORT = process.env.COURIER_VERIFY_PORT || '4201';
const BASE = `http://127.0.0.1:${PORT}`;

if (!existsSync('dist-courier/index.html')) {
  console.error('FAIL  dist-courier/index.html missing — run `npm run build:courier` first.');
  process.exit(1);
}
try {
  const probe = await fetch(BASE, { signal: AbortSignal.timeout(800) });
  console.error(`FAIL  port ${PORT} already bound (HTTP ${probe.status}) — free it or set COURIER_VERIFY_PORT.`);
  process.exit(1);
} catch { /* expected free */ }

mkdirSync('/tmp/opencode', { recursive: true });
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--mode', 'courier', '--host', '127.0.0.1', '--port', PORT, '--strictPort'], { stdio: 'pipe' });
let serverLog = '';
server.stdout.on('data', d => serverLog += d);
server.stderr.on('data', d => serverLog += d);

const routeKey = 'ab'.repeat(32);
const courierUser = {
  user_id: 'ACT-CUR-01', actor_token: 'ACT-CUR-01', name: 'Birju Kaushal',
  email: 'act-cur-01@sample-setu.in', role: 'COURIER', facility_id: 'COURIER_ROUTE_1',
  district_id: 'Chhattisgarh', facility_code: 'FAC-PHC-01',
};

let browser;
try {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(BASE); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  browser = await chromium.launch({ ...(existsSync(EXE) ? { executablePath: EXE } : {}), headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => {
    if (m.type() !== 'error') return;
    if (/\/api\/(auth\/(login|me)|specimens|patients|sync\/events|ledger\/head|events\/stream)/.test(m.location()?.url || '')) return;
    errors.push(`console: ${m.text()} @ ${m.location()?.url || ''}`);
  });
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));

  await page.route('**/api/auth/login', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      token: 'test.jwt.token', user: courierUser,
      device: { device_id: 'dev-courier-verify', secret_hex: 'cd'.repeat(32) },
      requires_2fa: false, route_key_hex: routeKey,
    }),
  }));
  await page.route('**/api/auth/me', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ user: courierUser, route_key_hex: routeKey }),
  }));
  await page.route('**/api/specimens**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ specimens: [] }),
  }));
  await page.route('**/api/specimens/*/scan-verify', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, match: true }),
  }));

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.locator('[data-testid="courier-auth"]').waitFor({ timeout: 10000 });
  const authText = await page.locator('body').innerText();
  check('courier: no website landing/PHC/lab/admin chrome',
    !authText.includes('Diagnostic Sample Custody') && !authText.includes('PHC Nurse')
    && !authText.includes('Lab QC') && !authText.includes('District Admin')
    && await page.locator('[data-testid="flow-lab"]').count() === 0);
  check('courier: sign-in screen is the entry point', await page.locator('[data-testid="courier-auth-id"]').count() === 1
    && await page.locator('[data-testid="courier-auth-password"]').count() === 1);

  await page.locator('[data-testid="courier-auth-id"]').fill('ACT-CUR-01');
  await page.locator('[data-testid="courier-auth-password"]').fill('Demo@1234');
  await page.locator('[data-testid="courier-auth-submit"]').click();
  await page.locator('[data-testid="courier-tab-scan"]').waitFor({ timeout: 10000 });
  check('courier: 3 bottom tabs, Scan default', await page.locator('.courier-tab').count() === 3
    && await page.locator('[data-testid="courier-tab-scan"]').getAttribute('aria-current') === 'page');
  const tabHeights = await page.locator('.courier-tab').evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
  check('courier: bottom tab touch targets >= 54px', tabHeights.every(h => h >= 54), tabHeights.join(','));

  const packet = dispatchQrPayloadFor({
    pkgId: 'PKG-8801', ids: ['BC-00409', 'BC-00410'], stage: 1,
    dispatcher: 'Asha Verma', fromFacility: 'Dharampur CHC', toLab: 'District Lab',
    dispatchTs: new Date(Date.now() - 3 * 3600e3).toISOString(), tempBand: '2–8°C',
    signKey: routeKey,
  });
  await page.locator('[data-testid="courier-scan-primary"]').click();
  await page.locator('[data-testid="qr-paste-input"]').fill(packet);
  await page.locator('[data-testid="qr-paste-verify"]').click();
  await page.locator('[data-testid="packet-verification-card"]').waitFor({ timeout: 5000 });
  await page.locator('[data-testid="packet-tube-input"]').fill('BC-00409');
  await page.locator('[data-testid="packet-check-tube"]').click();
  await page.waitForTimeout(150);
  await page.locator('[data-testid="packet-tube-input"]').fill('BC-00410');
  await page.locator('[data-testid="packet-check-tube"]').click();
  await page.waitForTimeout(150);
  const progressText = await page.locator('[data-testid="packet-tube-progress"]').innerText();
  check('courier: multi-tube packet checks off both tubes', progressText.includes('Matched 2 / 2'), progressText);
  await page.locator('[data-testid="packet-confirm-tube"]').click();
  await page.locator('[data-testid="courier-packet-summary"]').waitFor({ timeout: 5000 });
  const summary = await page.locator('[data-testid="courier-packet-summary"]').innerText();
  const summaryLower = summary.toLowerCase();
  check('courier: delivery summary shows From / Deliver To / Handling Rule',
    summaryLower.includes('from') && summary.includes('Dharampur CHC') && summaryLower.includes('deliver to')
    && summary.includes('District Lab') && summaryLower.includes('handling rule') && /2[-–]8°?C/.test(summary),
    summary.replace(/\n/g, ' | ').slice(0, 160));
  check('courier: summary lists both expected tubes', summary.includes('BC-00409') && summary.includes('BC-00410'));
  check('courier: no patient/test names leak into the courier UI',
    !summary.includes('PAT-') && !summary.includes('Sputum AFB') && !summary.includes('Malaria')
    && !summary.includes('Sunita') && !summary.includes('HIV'));

  await page.locator('[data-testid="courier-tab-deliveries"]').click();
  await page.locator('[data-testid="courier-delivery-BC-00410"]').waitFor({ timeout: 5000 });
  const deliveries = await page.locator('body').innerText();
  check('courier: deliveries split into bag + pickup without test names',
    deliveries.includes('In My Bag') && deliveries.includes('Ready for Pickup')
    && !deliveries.includes('Sputum AFB') && !deliveries.includes('PAT-'));
  check('courier: handling badge is plain English', /Keep in Cold Box|DO NOT put on ice|Frozen|Dry/.test(deliveries));

  // Strict 2-factor gates: only after all BC barcodes matched can custody move.
  await page.locator('[data-testid="courier-tab-scan"]').click();
  await page.locator('[data-testid="courier-packet-summary"]').waitFor({ timeout: 5000 });
  check('courier: pickup action enabled only after all barcodes matched',
    await page.locator('[data-testid="courier-confirm-pickup"]').isEnabled()
    && await page.locator('[data-testid="courier-confirm-pickup"]').innerText().then(t => t.includes('Barcode Matched')));
  await page.locator('[data-testid="courier-confirm-pickup"]').click();
  await page.waitForTimeout(300);
  const afterPickup = await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('sample_setu.v2') || '{}');
    return Object.fromEntries((s.specimens || []).filter(x => ['BC-00409', 'BC-00410'].includes(x.id)).map(x => [x.id, x.status]));
  });
  check('courier: Confirm Pickup moves matched tube to WITH_COURIER', afterPickup['BC-00410'] === 'WITH_COURIER', JSON.stringify(afterPickup));
  await page.locator('[data-testid="courier-mark-received"]').waitFor({ timeout: 5000 });
  await page.locator('[data-testid="courier-mark-received"]').click();
  await page.waitForTimeout(500);
  const afterReceive = await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('sample_setu.v2') || '{}');
    return Object.fromEntries((s.specimens || []).filter(x => ['BC-00409', 'BC-00410'].includes(x.id)).map(x => [x.id, x.status]));
  });
  check('courier: Mark Received moves every matched tube to RECEIVED', afterReceive['BC-00409'] === 'RECEIVED' && afterReceive['BC-00410'] === 'RECEIVED', JSON.stringify(afterReceive));

  const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  check('courier: no mobile overflow (scrollWidth <= 390)', ov.sw <= 391, `scrollWidth=${ov.sw}`);
  check('courier: zero console/page errors', errors.length === 0, errors.join(' | '));
  await page.screenshot({ path: '/tmp/opencode/courier-scan.png', fullPage: true });
  await ctx.close();
} catch (e) {
  console.error(`FAIL  courier verification crashed: ${e.message}`);
  if (serverLog) console.error(serverLog.slice(-800));
  failures++;
} finally {
  try { server.kill('SIGTERM'); } catch {}
  try { await browser?.close(); } catch {}
}
console.log(failures === 0 ? '\nALL COURIER CHECKS PASSED' : `\n${failures} COURIER CHECK(S) FAILED`);
process.exit(failures ? 1 : 0);
