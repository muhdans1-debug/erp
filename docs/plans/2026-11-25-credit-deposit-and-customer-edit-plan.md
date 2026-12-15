# Credit Deposit & Existing Customer Deposit Management Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Enable seamless charging of card deposits directly into customer credit tabs (without fixed calendar payday dates, collecting when the customer pays for credit), provide unambiguous visual indicators of credit deposit status, add deposit charging/editing inside the Customer Edit modal for existing customers (including customer "Esa"), and synchronize Turso Cloud DB with the POS runtime.

**Architecture:** The solution establishes a unified deposit lifecycle (`NONE` -> `IN_CREDIT` -> `HELD` -> `REFUNDED`) across both Turso Cloud DB and local SQLite replicas. The Edge API (`askar-edge-api`) and local Fastify server (`pos-mvp/routes/khata.js`) will persist deposit metadata and ledger transactions, automatically transitioning credit deposits to `HELD` whenever customer debt is settled. The frontend (`KhataHubModal.tsx`) adds a deposit management section inside `KhataEditModal` and distinctive status badges in customer cards.

**Tech Stack:** TypeScript, React 19, Tailwind CSS v4, Fastify, LibSQL / SQLite, Cloudflare Workers (Hono / Web standards).

---

### Task 1: Migrate Turso Cloud DB & Local Replicas for Deposit Schema Parity

**Files:**
- Modify/Execute: `pos-mvp/scripts/migrate_turso_deposits.mjs`
- Test: `pos-mvp/tests/verify_db_schema.mjs`

**Step 1: Write migration script to add missing columns to Turso Cloud DB and local DBs**
Ensure `Customer` table contains:
- `card_deposit_amount` (REAL DEFAULT 0.0)
- `card_deposit_status` (TEXT DEFAULT 'NONE')
- `card_deposit_receipt_no` (TEXT)
- `card_deposit_date` (TEXT)
- `card_type` (TEXT DEFAULT 'PHYSICAL_NFC')

```javascript
// pos-mvp/scripts/migrate_turso_deposits.mjs
import { createClient } from '@libsql/client';

const url = process.env.TURSO_DATABASE_URL || 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
const authToken = process.env.TURSO_AUTH_TOKEN || 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTM5MDgyNDAsImlkIjoiMDFhMTg0YjgtMjIwMS03YzJhLThlY2EtZDVkNDcyZjkxZGRlIiwia2lkIjoiQ0cxaFB3c3d5VWgwUlE5dzNZRDZRRmxuYk9rWUNCYklfVWJkSEhXS1hNNCIsInJpZCI6Ijk3MzEwYzA5LTMxYjUtNDNkNi1hY2ViLWNmYWY1MTIzZDRkNSJ9.U5P8GYK31KnUbgtrdvNKwau-ARB17g-Zk3PFBkz_Olu3DV5QQaFFTwbylLPV_LZMDwzwwJr-2lOelcD3IWyjAg';

const client = createClient({ url, authToken });

async function migrate() {
  console.log('🔄 Checking Turso Cloud Customer table schema...');
  const cols = await client.execute('PRAGMA table_info(Customer)');
  const colNames = new Set(cols.rows.map(r => r.name));

  const required = [
    { name: 'card_deposit_amount', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_amount REAL DEFAULT 0.0' },
    { name: 'card_deposit_status', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_status TEXT DEFAULT "NONE"' },
    { name: 'card_deposit_receipt_no', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_receipt_no TEXT' },
    { name: 'card_deposit_date', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_date TEXT' },
    { name: 'card_type', sql: 'ALTER TABLE Customer ADD COLUMN card_type TEXT DEFAULT "PHYSICAL_NFC"' }
  ];

  for (const col of required) {
    if (!colNames.has(col.name)) {
      console.log(`➕ Adding missing column ${col.name} to Turso...`);
      await client.execute(col.sql);
    } else {
      console.log(`✅ Column ${col.name} already exists.`);
    }
  }
  console.log('🎉 Turso Customer schema migration complete.');
}

migrate().catch(console.error);
```

**Step 2: Run migration and verify columns in Turso Cloud**
Run: `cd pos-mvp && node scripts/migrate_turso_deposits.mjs`
Expected: Output confirms columns added or already existing.

---

### Task 2: Update Edge API Customer Routes (`askar-edge-api/src/routes/khata.ts`)

**Files:**
- Modify: `askar-edge-api/src/routes/khata.ts:25-90` (GET `/customers` query)
- Modify: `askar-edge-api/src/routes/khata.ts:1660-1740` (POST `/customers` enrollment)
- Modify: `askar-edge-api/src/routes/khata.ts:1760-1860` (handleCustomerUpdate for Edit Customer)
- Modify: `askar-edge-api/src/routes/khata.ts:770-850` (POST `/customers/:id/settle` settlement logic)

**Step 1: Include deposit fields in `GET /customers` and `GET /customers/:id`**
Ensure `SELECT` in `askar-edge-api/src/routes/khata.ts` returns:
```sql
COALESCE(c.card_deposit_amount, 0.0) AS card_deposit_amount,
COALESCE(c.card_deposit_amount, 0.0) AS depositAmount,
COALESCE(c.card_deposit_status, 'NONE') AS card_deposit_status,
c.card_deposit_receipt_no,
c.card_deposit_date,
COALESCE(c.card_type, 'PHYSICAL_NFC') AS card_type
```

**Step 2: Implement Credit Deposit in `POST /customers` (Enrollment)**
Support `depositPaymentMode`:
- When mode is `'DEFERRED_CREDIT'` or `'DEFERRED_PAYDAY'`:
  - `card_deposit_amount = depositAmount`
  - `card_deposit_status = 'IN_CREDIT'`
  - Starting customer debt balance increases by `depositAmount`
  - Write `KhataLedger` entry with `type = 'CHARGE'`, `subledger_type = 'DEPOSIT_DEFERRED'`, reference = `Card Security Deposit (DEP-XXXXXX) - Charged to Credit Tab`
- When mode is `'CASH_UPFRONT'`:
  - `card_deposit_amount = depositAmount`
  - `card_deposit_status = 'HELD'`
  - Write `KhataLedger` entry with `type = 'CARD_DEPOSIT'`, `subledger_type = 'DEPOSIT'`, reference = `Card Security Deposit (DEP-XXXXXX) - Paid Cash at Counter (Held in Trust)`

**Step 3: Add Deposit Management to `handleCustomerUpdate` (Edit Customer Endpoint)**
Allow existing customers to be charged or updated with a deposit:
```typescript
if (body.depositAction === 'CHARGE_CREDIT') {
  const depAmt = Number(body.depositAmount || 3.0);
  const receiptNo = `DEP-${Date.now().toString().slice(-6)}`;
  updates.push('card_deposit_amount = ?', 'card_deposit_status = ?', 'card_deposit_receipt_no = ?', 'card_deposit_date = ?');
  args.push(depAmt, 'IN_CREDIT', receiptNo, new Date().toISOString());

  // Add deposit amount to balance and insert ledger charge
  statements.push({
    sql: `UPDATE Customer SET balance = balance + ? WHERE id = ?`,
    args: [depAmt, customerId]
  });
  statements.push({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at, subledger_type)
          VALUES (?, ?, ?, ?, 'CHARGE', ?, ?, 'SYNCED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'DEPOSIT_DEFERRED')`,
    args: [`DEP-${Date.now()}`, tenantId, customerId, depAmt, depAmt, `Physical Card Deposit (${receiptNo}) - Charged to Credit Tab`]
  });
} else if (body.depositAction === 'COLLECT_CASH') {
  const depAmt = Number(body.depositAmount || 3.0);
  const receiptNo = `DEP-${Date.now().toString().slice(-6)}`;
  updates.push('card_deposit_amount = ?', 'card_deposit_status = ?', 'card_deposit_receipt_no = ?', 'card_deposit_date = ?');
  args.push(depAmt, 'HELD', receiptNo, new Date().toISOString());

  statements.push({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at, subledger_type)
          VALUES (?, ?, ?, 0, 'CARD_DEPOSIT', 0, ?, 'SYNCED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'DEPOSIT')`,
    args: [`DEP-${Date.now()}`, tenantId, customerId, `Card Security Deposit (${receiptNo}) - Collected in Cash (Held in Trust)`]
  });
}
```

**Step 4: Automatic Transition on Debt Settlement (`POST /customers/:id/settle`)**
When customer pays down their credit debt (regardless of calendar date):
If `card_deposit_status === 'IN_CREDIT'`, transition to `'HELD'`:
```typescript
if (currentDepositStatus === 'IN_CREDIT') {
  statements.push({
    sql: `UPDATE Customer SET card_deposit_status = 'HELD', card_deposit_date = CURRENT_TIMESTAMP WHERE id = ?`,
    args: [customerId]
  });
  statements.push({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at, subledger_type)
          VALUES (?, ?, ?, 0, 'CARD_DEPOSIT', 0, ?, 'SYNCED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'DEPOSIT')`,
    args: [`DEP-SETTLE-${Date.now()}`, tenantId, customerId, `Card Deposit Cleared with Credit Payment - Now Held in Custodial Trust`]
  });
}
```

**Step 5: Deploy Edge API to Cloudflare Workers**
Run: `cd askar-edge-api && npm run deploy`
Expected: Cloudflare Worker builds and deploys successfully.

---

### Task 3: Parity Alignment in Local POS Backend (`pos-mvp/routes/khata.js`)

**Files:**
- Modify: `pos-mvp/routes/khata.js` (getAllCustomersWithBalances, customer update, customer settle)
- Test: `pos-mvp/tests/credit_deposit_settle.test.mjs`

Ensure identical logic is active in `pos-mvp/routes/khata.js` so that offline mode on the Sunmi terminal operates identically to edge cloud mode.

---

### Task 4: Enhance Customer Edit Modal with Security Deposit Controls

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx:4156-4350` (`KhataEditModal`)

**Step 1: Add state and UI for Deposit Management inside `KhataEditModal`**
Provide cashiers with:
1. **Current Deposit Status Display**:
   - 🟢 `HELD`: `Card Deposit: BD 3.000 Paid & Held in Trust`
   - 🟡 `IN_CREDIT`: `Card Deposit: BD 3.000 Charged in Credit (Unpaid / Due with Tab)`
   - ⚪ `NONE`: `No Card Deposit on Account`
2. **Action Buttons**:
   - **`[ + Charge Deposit to Credit (BD 3.000) ]`**: Adds BD 3.000 to credit balance, marks status as `IN_CREDIT`. Will be collected when customer pays credit.
   - **`[ 💵 Collect Deposit in Cash (BD 3.000) ]`**: Customer pays BD 3.000 cash at counter, marks status as `HELD`.
   - **`[ 💸 Refund Deposit ]`**: Available if deposit is `HELD` and grocery debt is 0.

---

### Task 5: Enhance Customer List & Card Badges with Unambiguous Indication

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx:1870-1910` (Customer Details Bar)
- Modify: `pos-mvp/src/components/KhataHubModal.tsx:3170-3200` (Customer Card Badge)
- Modify: `askar-khata-pwa/src/KhataStatement.jsx` (Customer Statement view)

**Step 1: Update badges to distinguish between Credit Deposit vs Paid Deposit**
```tsx
{/* Deposit Status Badge */}
{customer.card_deposit_status === 'IN_CREDIT' ? (
  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-100 text-amber-800 border border-amber-300">
    <CreditCard size={11} className="text-amber-600" />
    <span>Deposit in Credit: BD {Number(customer.card_deposit_amount || 3).toFixed(3)} (Due)</span>
  </span>
) : customer.card_deposit_status === 'HELD' ? (
  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black bg-emerald-100 text-emerald-800 border border-emerald-300">
    <ShieldCheck size={11} className="text-emerald-600" />
    <span>Deposit Paid: BD {Number(customer.card_deposit_amount || 3).toFixed(3)} (Held)</span>
  </span>
) : (
  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-500 border border-slate-200">
    <span>No Deposit</span>
  </span>
)}
```

---

### Task 6: Direct Fix for Customer "Esa"

**Files:**
- Execute: `pos-mvp/scripts/apply_deposit_esa.mjs`

Apply the deposit to customer "Esa" (`d71e71a5-de45-46b8-884b-da94b4e9d0e4`):
- Sets `card_deposit_amount = 3.000`
- Sets `card_deposit_status = 'IN_CREDIT'`
- Updates debt balance to include the BD 3.000 deposit
- Inserts `KhataLedger` charge so it appears on their statement ledger and is ready to be collected when they pay for their credit.

---

### Task 7: Rebuild Web Bundle, Package APK & Update Sunmi Terminal

**Files:**
- Run: `cd pos-mvp && npm run build`
- Run: `powershell -NoProfile -ExecutionPolicy Bypass -File "pos-mvp/build_and_package_apk.ps1"`
- Run: `powershell -NoProfile -ExecutionPolicy Bypass -File "pos-mvp/push_sunmi_adb.ps1"`
- Verification: Capture screenshot of Customer "Esa" with deposit badge and open Customer Edit modal showing deposit controls.
