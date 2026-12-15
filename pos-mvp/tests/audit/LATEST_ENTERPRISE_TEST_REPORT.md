# Askar ERP Enterprise Full-Workflow & All-Endpoint Verification Report

- **Generated:** 2026-12-12
- **Master Runner:** [run-enterprise-test-suite.ps1](file:///c:/Users/ACER/Desktop/erp/scripts/run-enterprise-test-suite.ps1)
- **Verification Snapshot Source:** Disposable cloned snapshot of `backups-from-lenovo/backup_2026-12-10_16-51-58.db` running on isolated local sandbox `http://127.0.0.1:3098` (`DISABLE_EXTERNAL_SYNC=true`, `DISABLE_TURSO_CLOUD=true`, `ENABLE_TURSO_REPLICA=false`).
- **Store #1 (`192.168.8.45:3000` / `store_askar_01`) & Plan 1 Host Sandbox (`C:\hasee\pos-mvp\local.db`):** Never mutated; Store #1 confirmed unreachable off-LAN (`[W12] UNREACHABLE_OFF_LAN`) with `tursoConnected=false`.

---

## Executive Summary

**Result:** `ENTERPRISE SUITE RESULT: ALL STAGES PASSED` (Exit Code `0`, full run duration `1m57s`).

| Stage | Scope | Result | Verified Counts / Metrics |
| :--- | :--- | :--- | :--- |
| **Layer 1A** | Monorepo Typecheck & Production Builds | **PASS** | All 6 apps built cleanly (`pos-mvp`, `askar-edge-api`, `askar-control-api`, `askar-control-plane`, `askar-khata-pwa`, `askar-admin-dashboard`) |
| **Layer 1B** | Unit Tests, Contracts, Parity & Query Plan Gates | **PASS** | `pos-mvp` unit suite `50/50`, `fresh_schema_smoke` PASS (`0` discrepancies), `edge_local_parity` PASS, `posMath`, `depositIsolation`, `test_deposit_entity_isolation`, `khata_allocation`, `fifo_debt_aging` `4/4`, `modular_regression` `11/11`, `walletCardInvariant` `6/6`, `query_plan_audit` (`EXPLAIN QUERY PLAN` + 50k-row read SLA PASS) |
| **Layer 2 & 3** | Security, Ledger, Hardware & Financial Invariants | **PASS** | Master audit `75/75 (100.0%)` across Parts 1–8 (`7.24s`), `auth_boundary` `5/5`, `dual_card_deadlock_engine` `4/4`, `solvency_and_freeze_invariants` `6/6`, `test_deferred_payday_deposit` PASS, `engines_3_4_5_invariants` `5/5` |
| **Layer 4** | All-Endpoint Contract & Fuzz Sweeper | **PASS** | `1163/1165` endpoints verified with `0` unhandled `5xx` errors (`pos-mvp`: `334/334`, `askar-edge-api`: `761/761`, `askar-control-api`: `68/70` with `41` auth boundary checks; 2 SSE streams skipped intentionally) |
| **Layer 5** | 12 End-to-End Enterprise Business Workflows | **PASS** | `12/12` workflows (`W1`–`W12`, including Playwright Chromium Stay-Put Multi-Cart UI & Sunmi viewport check `[W6]`) |

---

## Detailed Coverage Breakdown

### Layer 1A: Monorepo Typecheck & Builds
- `pos-mvp`: `tsc && vite build` (`2218` modules transformed, exit `0`)
- `askar-edge-api`: `npx tsc --noEmit` (exit `0`)
- `askar-control-api`: `npm run typecheck` (exit `0`)
- `askar-control-plane`: `npm run typecheck && npm run build` (exit `0`)
- `askar-khata-pwa`: `npm run build` (exit `0`)
- `askar-admin-dashboard`: `npm run build` (exit `0`)

### Layer 1B: Static Contracts, Unit Tests & Schema Gates
- `pos-mvp` Unit Suite (`node --test tests/unit/*.mjs`): `50/50` passed, `0` failed.
- Schema & Parity Gates: `fresh_schema_smoke.mjs`, `edge_local_parity.mjs`, `posMath.test.mjs`, `depositIsolation.test.mjs`, `test_deposit_entity_isolation.mjs`, `khata_allocation.test.mjs`, `fifo_debt_aging.test.mjs` (`4/4`), `modular_regression.test.mjs` (`11/11`).
- Khata PWA Wallet Invariants (`askar-khata-pwa/tests/walletCardInvariant.test.mjs`): `6/6` passed.
- Query Plan & Scale Audit (`scripts/query_plan_audit.mjs`): 50k Sale Invoice Lookup `0.25 ms`, Monthly Sales Report `3.77 ms`, Khata Statement `0.61 ms`, Expense Type List `0.68 ms`.

### Layer 2 & 3: 75-Test Security/Ledger/Hardware Matrix & Financial Invariants
- **Master Audit Scorecard (`run_all_audits.mjs`):** `75 / 75 (100.0%)`
  - Part 1: Auth & Access Boundary (`14/14`)
  - Part 2: Khata Ledger & Financial Invariants (`5/5`)
  - Part 3: Offline-First Sync & Concurrency (`5/5`)
  - Part 4: API Contracts & Input Fuzzing (`7/7`)
  - Part 5: Hardware Peripherals & Reliability (`8/8`)
  - Part 6: Multi-Tenant & Fleet Security (`13/13`)
  - Part 7: Admin Dashboard & Hardware Bridge (`10/10`)
  - Part 8: Customer Khata PWA, Scale & Restock (`13/13`)
- `auth_boundary.test.mjs`: `5/5` passed.
- `dual_card_deadlock_engine.test.mjs`: `4/4` passed.
- `solvency_and_freeze_invariants.test.mjs`: `6/6` passed.
- `test_deferred_payday_deposit.mjs`: `6`-step lifecycle passed (`DEFERRED_PAYDAY -> HELD -> Month 2`).
- `engines_3_4_5_invariants.test.mjs`: `5/5` passed.

### Layer 4: All-Endpoint Contract & Fuzz Sweeper (`all_endpoints_sweep.mjs`)
- `pos-mvp`: `334` discovered, `334` tested, `0` unhandled `5xx`/errors.
- `askar-edge-api` (local Hono + SQLite test harness): `761` discovered, `761` tested, `0` unhandled `5xx`/errors.
- `askar-control-api` (local Hono + SQLite test harness): `70` discovered, `68` tested, `41` auth checks, `0` unhandled `5xx`/errors.
- **Intentionally Skipped (`2` endpoints):** `askar-control-api` SSE stream routes `/stream` and `/ingest/stream` are skipped in `all_endpoints_sweep.mjs` so infinite Server-Sent Event streams do not hang the synchronous contract sweep.

### Layer 5: 12 End-to-End Business Workflows (`full_workflows_e2e.mjs`)
- `[W1]` Shift Open, Drawer Cash Flow & Blind Shift Close (`254ms`) — expected `BD 51.500`, variance `BD 0.000`
- `[W2]` Retail Sale, Scale EAN-13 PLU, Bill History & Partial Refund Stock Restore (`143ms`) — `INV-T1-007071`, `1.25kg`, stock `18 -> 16`
- `[W3]` Sunmi Fast-Lane Credit, Freeze Defense & Credit Limit Guard (`72ms`)
- `[W4]` Product vs Customer Badge Separation (`AKC-` / `?akp=1`) (`46ms`)
- `[W5]` Yellow Card Studio Inspect, Zero-Debt Bind, Debt PIN Rebind & Unbind (`174ms`)
- `[W6]` Stay-Put Multi-Cart UI & Sunmi Viewport Check (Playwright) (`7908ms`) — active cart stayed put across NFC punch, `0` blurs
- `[W7]` Khata FIFO Repayment, Mess Odd-Fil Split & Member Departure (`147ms`) — split `BD 3.000`, FIFO settled, departed
- `[W8]` Catalog Quick Price Change, Produce Update & Inventory Wastage (`37ms`)
- `[W9]` Plan Tier Entitlements & Billing Grace Dunning Matrix (`1ms`) — Plan 1 / Plan 2 / Soft-Lock / Hard-Suspend
- `[W10]` Setup Status, Device Pairing Status & Desktop Runtime Readiness (`89ms`)
- `[W11]` Hot SQLite Backup Creation & Diagnostic Log Safety (`242ms`)
- `[W12]` Sandbox Air-Gap Enforcement & Real Store #1 Untouched (`84ms`)

---

## Root-Cause Fixes Implemented & Verified

1. **SQLite Event-Loop Deadlock & Concurrency Resilience ([db.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/db.js)):**
   - Startup `PRAGMA` statements were previously launched in parallel (leaving pooled `@libsql/client` handles with inconsistent settings), while `PRAGMA busy_timeout = 10000` synchronously froze the single-threaded Node.js event loop inside `Statement.run()` whenever background notifications or concurrent writes hit `SQLITE_BUSY`, starving active `db.transaction` continuations before `tx.commit()`.
   - Applied startup pragmas sequentially with a non-blocking `25ms` `busy_timeout`, added jittered async `withBusyRetry` across `execute`/`batch`/`transaction` (`maxAttempts = 18` for transaction acquisition), and serialized in-process `db.transaction` + `db.batch` calls via `acquireTxLock()`.
2. **Notification Schema DDL Thrashing ([pushNotificationService.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/services/pushNotificationService.js)):**
   - Changed `persistNotificationLog` to use cached `ensureLocalPushSchema()` when writing to local `db` instead of re-executing 5 `CREATE TABLE/INDEX IF NOT EXISTS` statements per notification.
3. **Startup Background Job Contention ([shadowLedger.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/services/shadowLedger.js), [paydayJob.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/src/automation/paydayJob.js), [khataDueSyncService.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/services/khataDueSyncService.js)):**
   - Reduced `ShadowLedger.sealPendingRows` batch chunk size from `200` to `100` with `20ms` inter-chunk yields, staggered the boot Khata due-date catch-up sweep from `15s` to `22s` (away from the `15s` financial proof pass), and added `10ms` cooperative yields every 15 customers in `runCatchupDueReminders`.
4. **Prior Verified Fixes Included in This Verified Build:**
   - Edge NFC/Mess Manager auth tightening & hardware drawer/print RBAC ([khata.ts](file:///c:/Users/ACER/Desktop/erp/askar-edge-api/src/routes/khata.ts), [hardware.ts](file:///c:/Users/ACER/Desktop/erp/askar-edge-api/src/routes/hardware.ts)).
   - Removal of hardcoded `'1234'` / `'9999'` Manager PIN fallbacks across POS backend/frontend, Admin Dashboard, and unit tests ([auth.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/middleware/auth.js), [shifts.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/routes/shifts.js), [khata.js](file:///c:/Users/ACER/Desktop/erp/pos-mvp/routes/khata.js), [authUtils.ts](file:///c:/Users/ACER/Desktop/erp/pos-mvp/src/utils/authUtils.ts), [AdminAuthGuard.jsx](file:///c:/Users/ACER/Desktop/erp/askar-admin-dashboard/src/components/AdminAuthGuard.jsx), [ManagerDashboard.tsx](file:///c:/Users/ACER/Desktop/erp/askar-admin-dashboard/src/components/ManagerDashboard.tsx)).
   - Deferred Payday `3.000 BHD` card deposit isolation in `handleCustomerSettle`, `AKC-` prefix normalization, `400`/`404`/`409` guards on POS/Edge endpoints, `Shift` FK Tenant/Store bootstrap, CloudSync backoff order fix, and Edge `WhatsAppMessageLog` column safety.

---

## Pre-Existing Store #1 Snapshot Observations (Untouched on Production)

Running against a disposable copy of `backups-from-lenovo/backup_2026-12-10_16-51-58.db` surfaced two historical Store #1 database items that were **not** mutated in production:
1. **Historical `Employee` Row (`emp_manager_1234`):** An active row (`id = 'emp_manager_1234'`, `name = 'Duty Manager'`, `role = 'MANAGER'`) in Store #1's snapshot uses PIN `'1234'` (same PIN as cashier `emp_cashier_1`). Deactivating or rotating its PIN on Store #1 during a maintenance window prevents cashier PIN `1234` from passing DB-backed manager auth. (`run-enterprise-test-suite.ps1` deactivates this row inside the disposable temp copy only.)
2. **Legacy Khata Drift (`1` Customer, `BD 0.500`):** Both Audit `2.2` and `scripts/financial_integrity_gate.mjs --strict-khata` on an unmodified snapshot copy detected `1` historical account with balance drift (`WASEEM MADAR` `500a3b83-b751-415d-8a06-e796db504a1c`: `Recorded=7.725`, `LedgerSum=8.225`, diff `BD 0.500`; `Dup Invoices: 0 | Unbalanced Journals: 0 | Broken Hash Links: 0 | Due Cycle Drift: 0`).
