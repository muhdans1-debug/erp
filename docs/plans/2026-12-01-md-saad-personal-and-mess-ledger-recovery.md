# MD SAAD NASS Personal & Mess Statement Recovery Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task after user review and approval.

**Goal:** Remove all manual balance adjustments and corrupted duplicate `KH-555980` offline-replay entries from **MD SAAD NASS** (`e75a89f3-1e2c-4a36-8b6c-fa39656d45ce`), rebuild his **Personal Statement** from verified card purchases and previous book balance, and rebuild his **Mess Statement** (`SAAD KHAYAM MESS`, `mess_mx35adifyr1m`) to match **KHAYAM BACHA NASS** (`5062abd5-619a-4e45-bac9-931af561537d`) 1:1 across both Turso Cloud and `pos-mvp/local.db`, plus prevent future offline settlement replay storms.

**Architecture:** Clean the ledger in both Turso Cloud and `pos-mvp/local.db` inside a deterministic script, recalculate running balances and `Customer.balance`, fix `subledger_type` mismatches in `local.db`, and add `idempotencyKey` deduplication + sync locking to `KhataHubModal.tsx`, `offlineSync.ts`, `askar-edge-api/src/routes/khata.ts`, and `pos-mvp/routes/khata.js`.

**Tech Stack:** LibSQL / Turso, SQLite (`pos-mvp/local.db`), React/TypeScript (`pos-mvp`), Hono/Cloudflare Workers (`askar-edge-api`).

---

## Audit Findings (Verified Ground Truth)

### A. MD SAAD NASS — Genuine Personal Purchases & Opening Balance (`3.550 BD` total charges)
| Date (Bahrain) | Ledger / Invoice ID | Type | Amount | Description |
| :--- | :--- | :--- | :--- | :--- |
| 2026-11-29 10:44 | `OB-1795949045761-925681` | `OPENING_BALANCE` | **`+3.250 BD`** | Previous Physical Book Balance |
| 2026-11-29 13:50 | `tx_inv_INV-1795949449775` | `CHARGE` (`CREDIT`) | **`+0.200 BD`** | Card Purchase (`INV-1795949449775`) |
| 2026-12-01 14:09 | `tx_inv_INV-1796123343879` | `CHARGE` (`CREDIT`) | **`+0.100 BD`** | Card Purchase (`INV-1796123343879`) |
| **Total Genuine Personal Charges** | | | **`3.550 BD`** | |

*Card Security Deposit:* `DEP-1795949045761-948248` (`3.000 BD`, Receipt `DEP-045761`, Status: `HELD` in custodial trust — does not add to grocery tab).

### B. MD SAAD NASS — Contaminated Personal Entries to Remove / Confirm
1. **2 Manual Adjustments (TO REMOVE):**
   - `tx_adj_1795966641459_coccv` (`2026-11-29 15:37:21`): `+3.300 BD` (`ADJ-MANUAL` — `"Test adjustment"`)
   - `tx_adj_1796124087588_b7pc5` (`2026-12-01 11:21:27`): `+38.675 BD` (`ADJ-MANUAL` — `"Reconciliation with Paper Notebook"`)
2. **Void / Test Reversal Entries (TO CLEAN):**
   - `tx_rev_1795966650293_67s60` (`+0.200 BD`, `VOIDED-REV-81_9hirn (Test Duplicate)`)
   - `tx_rev_1795966872298_pys25` (`0.000 BD`, `CARD_DEPOSIT_VOID`)
   - `tx_settle_1795959313281_9hirn` (`-0.200 BD`, `VOIDED`)
   - `tx_settle_dep_1795959313435_ok17i` (`-3.000 BD`, `VOIDED`)
3. **14 Duplicate `KH-555980` Offline-Queue Replays (TO REMOVE):**
   - `-0.050 BD` (`tx_settle_1795959313435_cn0nw`), `-3.250 BD` (`tx_settle_1795959315019_jix4a`) on Nov 29
   - `-0.200`, `-0.475`, `-3.000 (Deposit)`, `-0.250` on Nov 30 `15:18`
   - 9x `-3.250 BD` burst on Dec 1 `04:20:39`–`04:27:54`
4. **Initial Payment `tx_settle_1795951561834_xxi02` (`2026-11-29 14:26:01`, `-3.250 BD`, `KH-555980`) — CONFIRM WITH USER:**
   - **Option 1 (Keep `-3.250 BD` payment on Nov 29):** Personal Balance = `3.550 - 3.250` = **`0.300 BD`** *(and Total with Mess = `0.300 + 4.225 = 4.525 BD`)*.
   - **Option 2 (If `KH-555980` was completely a test / never paid):** Personal Balance = **`3.550 BD`** *(and Total with Mess = `3.550 + 4.225 = 7.775 BD`)*.

### C. `SAAD KHAYAM MESS` (`mess_mx35adifyr1m`) — Reference Comparison with `KHAYAM BACHA NASS`
**KHAYAM BACHA NASS** (`5062abd5-619a-4e45-bac9-931af561537d`) has the clean, uncorrupted mess ledger (**`4.225 BD`**):
| Date (Bahrain) | Invoice / Ref | Khayam Share | Saad Share (True) | Notes |
| :--- | :--- | :--- | :--- | :--- |
| 2026-11-30 10:48 | `OB-MESS-mx35adim-tm9c2-0` | `+2.525 BD` | `+2.525 BD` | Mess Opening Balance (2 members) |
| 2026-11-30 13:51 | `INV-1796035861580` (Total `0.100`) | `+0.050 BD` | `+0.050 BD` | Shopper: MD SAAD NASS |
| 2026-11-30 20:03 | `INV-1796058197137` (Total `0.500`) | `+0.250 BD` | `+0.250 BD` | Shopper: KHAYAM BACHA NASS |
| 2026-12-01 04:33 | `INV-1796088806545` (Total `0.400`) | `+0.200 BD` | `+0.200 BD` | Shopper: KHAYAM BACHA NASS |
| 2026-12-01 14:06 | `INV-1796123206192` (Total `0.200`) | `+0.100 BD` | `+0.100 BD` | Shopper: MD SAAD NASS |
| 2026-12-01 17:43 | `INV-1796136238527` (Total `2.200`) | `+1.100 BD` | `+1.100 BD` | Shopper: KHAYAM BACHA NASS |
| **True Mess Share** | | **`4.225 BD`** | **`4.225 BD`** | **Group Total = `8.450 BD`** |

**Corrupted `KH-555980` Mess Payments on Saad (TO REMOVE):**
- `tx_settle_1796041080900_rljh5` (`2026-11-30 15:18:00`): `-2.575 BD` (`Mess Balance`)
- `tx_settle_1796088038582_jsk0r` (`2026-12-01 04:20:38`): `-0.250 BD` (`Mess Share`)
- `tx_settle_1796088038582_h0zn6` (`2026-12-01 04:20:38`): `-3.000 BD` (`Mess Advance Credit`)

---

### Task 1: Clean MD SAAD NASS Personal & Mess Ledgers in Both Turso Cloud and `pos-mvp/local.db`

**Files:**
- Run one-time cleanup/reconciliation script against Turso Cloud + `pos-mvp/local.db` (and delete script after completion).

**Steps:**
1. Delete the 2 manual adjustment rows (`tx_adj_1795966641459_coccv`, `tx_adj_1796124087588_b7pc5`), test/voided reversal rows, all 3 corrupted Mess payment rows (`-2.575`, `-0.250`, `-3.000`), and the 14 duplicate `KH-555980` Personal/Deposit replay rows from `KhataLedger` on **both Turso and `local.db`** (plus keep or remove `tx_settle_1795951561834_xxi02` `-3.250 BD` based on user confirmation of Option 1 vs Option 2).
2. Fix `subledger_type = 'MESS_SHARE'` in `pos-mvp/local.db` for all `mess_id = 'mess_mx35adifyr1m'` rows (`khata_INV-1796035861580...`, `khata_INV-1796058197137...`, `khata_INV-1796088806545...`, `khata_INV-1796123206192...`, `khata_INV-1796136238527...`) so local POS and Turso Cloud match bit-for-bit.
3. Recompute sequential `running_balance` across Saad's clean chronological ledger and update `Customer.balance` (`0.300 + 4.225 = 4.525 BD` under Option 1, or `3.550 + 4.225 = 7.775 BD` under Option 2) on both Turso and `local.db`.

---

### Task 2: Prevent Future `KH-555980`-Style Offline Settlement Replay Storms

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx` (lines 1915-1965)
- Modify: `pos-mvp/src/utils/offlineSync.ts` (lines 155-338)
- Modify: `askar-edge-api/src/routes/khata.ts` (`POST /customers/:id/settle`)
- Modify: `pos-mvp/routes/khata.js` (`POST /api/customers/:id/settle`)

**Steps:**
1. Generate and include `idempotencyKey: settleId` (and `receiptNo: tempReceiptNo`) in `KhataHubModal.tsx` when calling `/api/customers/:id/settle` AND when saving to `saveOfflineKhataSettlement(...)`.
2. Add an in-memory `isSyncingSettlements` mutex lock in `offlineSync.ts` so two timers cannot fire the same queued settlement 0.5s apart, and include `idempotencyKey: item.idempotencyKey || item.id || item.receiptNo` in the sync request body.
3. On both `askar-edge-api` and `pos-mvp` `/settle` endpoints, deduplicate on `idempotencyKey` / `(customerId, reference)` within `KhataLedger` so any retried/replayed settlement with the same receipt or idempotency key returns `{ success: true, deduplicated: true }` without inserting duplicate `PAYMENT` rows.

---

### Task 3: Deploy & Verify Live Across POS, Edge API, Dashboard & APK

**Steps:**
1. Build `pos-mvp` (`npm run build`), deploy `askar-edge-api` (`npx wrangler deploy`) and `askar-pos-web` (`npm run deploy`).
2. Query `https://askar-edge-api.layali-askar-pos.workers.dev/api/khata/e75a89f3-1e2c-4a36-8b6c-fa39656d45ce/tab` and verify:
   - `messShare === 4.225` (exact match to `KHAYAM BACHA NASS`)
   - `messGroupTotal === 8.45` (`4.225 + 4.225`)
   - `personalBalance === 0.300` (Option 1) or `3.550` (Option 2)
   - Zero `ADJ-MANUAL` or duplicate `KH-555980` rows in statement.
