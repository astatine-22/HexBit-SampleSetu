# sample_setu

**Theme 4: Public Health Systems & Diagnostic Assurance — Diagnostic Sample Integrity Across Disconnected Health Facilities**

Every Specimen Verified. Zero Ghost Reports. Rural PHC-to-Lab sample integrity, cold-chain tracking, and offline-first hash-chained custody — built for PHCs in Chhattisgarh-like conditions: intermittent power, no reliable network, shared phones, couriers on motorbikes.

## Run

```bash
npm install
npm run dev      # http://127.0.0.1:5173
npm test         # 24 unit tests (node --test)
npm run build    # production build in dist/ (incl. sw.js PWA)
node scripts/verify-browser.mjs   # headless Chromium E2E: 45 checks, desktop+mobile, offline reload
```

## 🎯 Judge Cheat-Sheet — exact 2-minute live demo script

Open the app → **Launch Dashboard**. Use the **Judge Demo Guide** bar at the top of the dashboard — it highlights the exact next role/button (it never bypasses the real TOTP/QC/hash logic; you still click every custody step yourself). Seeded stories: `BC-00408/PAT-2214` fully authorised · `BC-00409/PAT-1987` stuck with courier · `BC-00410/PAT-2301` awaiting pickup · `BC-00411/PAT-1755` 11.3°C excursion.

**Scenario A — Offline Happy Path (~60s)**
1. **Guide → Start Scenario A.** Role is set to PHC/Collection Staff, specimen `BC-00410` selected.
2. **Issue handoff TOTP** → read the 6-digit code → switch to **Courier** → (optional: 📷 *Scan QR / Paste Payload* → paste the QR payload shown on the specimen card → "QR verified" badge) → enter code → **Verify & accept custody**.
3. Courier: **record a temperature** (try `11.3` to see an excursion flag — or keep `4.5`), then toggle **Offline** (top bar) — the stage-2 issue/accept still works and events queue as *pending*.
4. Switch to **Lab Technician**, enter the stage-2 TOTP to receive → **QC Accept** → toggle **Online** → **Sync now** (pending flushes, in hash-chain order).
5. Lab Technician **enter & lock result** → switch to **Authorising Pathologist (2FA sign-off)** → **Authorise report**.
6. **Patient verification tab**: `BC-00410 / PAT-2301` → the authorised report appears — and *only* this authorised version can.

**Scenario B — Rejection & Recovery (~60s)**
1. **Guide → Start Scenario B** (selects excursion specimen `BC-00411`).
2. Courier handoff → Lab Technician receives → **QC Reject** (`Temperature excursion`) — the specimen is now terminal.
3. Switch to **Pathologist** and look for *Authorise*: **it does not exist** for a REJECTED specimen — the lock is structural, not a disabled button.
4. Switch to **Supervising Clinician / MO** → **Order recollection** — a NEW linked tube is created; switch to PHC Collector and **confirm its pre-seal volume check** before it may dispatch.
5. **Patient verification** on the OLD barcode (`BC-00411/PAT-1755`) → refuses: *"REJECTED at lab QC — no report exists or ever will"* — no false "completed" status is ever shown.

**One-line proofs to try anytime:** Collect tab with `1 mL` for a CBC (hard-blocked at pre-seal) · Hash ledger → *Simulate duplicate packet* → *Reconcile* (dropped by hash) · *Simulate tampering* → *Verify chain* fails at that seq · Oversight tab (`BC-00409` stuck-unacknowledged, SLA/rejection metrics from the ledger alone) · 🖨 **Print Label** on any specimen (real Code-128 sheet) · DevTools → Network **Offline** → reload (service worker serves the app; handoffs still work).

## Architecture & security summary

| Layer | Mechanism |
|---|---|
| **Permanent identity** | Real **Code-128B** 1D barcode (`BC-00412`) printed once at collection — any scanner/phone app reads the exact ID (`src/lib/codes.js`) |
| **Dynamic handoff proof** | **Signed QR + offline TOTP**: QR carries `{id, stage, TOTP-counter, chain-head prefix, HMAC-SHA256 sig}`; the 6-digit TOTP (RFC 6238, 30s step, ±1 window for clock drift) is verified locally by the receiver's device from the shared secret — **no internet, no SMS**, codes expire and are stage-bound (replay fails) |
| **Tamper evidence** | **SHA-256 hash-chained event log**: every event hashes the previous event's hash; edit any past record and verification fails at that exact sequence (`src/lib/sha256.js`, zero-dependency) |
| **Hard locks** | Lab **QC gate** (accept → testing; reject with coded reason → terminal). `REJECTED`/unverified specimens structurally cannot reach result entry, authorisation, or patient release. Authorisation is pathologist-only and blocked on excursion/broken seal — *ghost reports are impossible by construction* |
| **Offline reconciliation** | Canonical order = hash-chain sequence, never device timestamps (clock-skew flagged) or arrival time; duplicate packets deduplicated by event hash; corrupt `localStorage` recovers to seed instead of crashing |
| **True offline app** | **Service worker + PWA manifest** (`public/sw.js`): after first visit the app reloads and operates with the browser network genuinely OFF — proven in E2E via `context.setOffline(true)` + reload + a full TOTP handoff |
| **Scanner input** | In-product scanner modal: `BarcodeDetector` if available, else bundled **jsQR** on camera frames (lazy chunk); paste-decoded-payload path with identical local verification for permission-less devices |

Data flow: `PHC device (collect/pre-seal) →[QR+TOTP] Courier (temp/delay) →[QR+TOTP] Lab (QC/result lock) → Pathologist (authorise) → Patient verify` — every arrow is a hash-chained ledger event; the district server (production) only receives an already-verifiable chain.

## Prototype vs. Production

| Concern | This prototype (demo) | Production path |
|---|---|---|
| TOTP/QR signing key | Single labelled demo route key in source (`ROUTE_KEY_DEMO`) | Per-device keys in Android Keystore/HSM, provisioned + rotated per route; QR signed per device |
| Custody store | `localStorage` on one device, role-switching simulates 5 devices | Central PostgreSQL + per-facility encrypted queues; devices sync signed event batches, server verifies chains before accepting |
| Sync | "Sync now" marks local events synced | mTLS batch sync with idempotency keys (= event hashes here), server-side chain verification, conflict = fork evidence never overwrite |
| Identity | Pseudonymised `PAT-xxxx` codes (seeded) | ABHA-linked pseudonymous IDs, consent-scoped; no names on tubes |
| Scanning | Camera via `BarcodeDetector`/jsQR + paste fallback; jsQR pixel-decode proven in CI harness | Same, plus hardware scanners + printed-label stock calibration (100% scale) |
| Authors/roles | In-app role switcher (judge demo) | SSO + role certificates; pathologist 2FA = hardware key / WebAuthn |
| Offline shell | Hand-rolled 60-line service worker (cache-first + SWR) | Workbox with versioned precache & background-sync outbox |
| Backend | None (by design — chain format is the interop contract) | District server verifies hash chains, serves SLA/rejection dashboards & alerts (stuck specimens, excursions) |

## Honest demo limits

- Codes are real and proven decodable (jsQR decode of rendered pixels in headless Chromium); a physical phone-camera/print test still needs hardware — print labels at 100% scale.
- Camera scanning needs a real camera + permission; in headless tests the paste path exercises the identical verification.
- Single-device role switching stands in for separate PHC/courier/lab devices; the TOTP is displayed on-device instead of read aloud.

See `stage.txt` for the mandated stage log (problem view, decisions, actions, verification evidence per stage).
# HexBit-SampleSetu
# HexBit-SampleSetu
