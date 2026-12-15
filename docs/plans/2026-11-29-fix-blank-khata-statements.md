# Fix Blank Khata Statements (Personal & Mess) Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Fix the issue where transaction statements render blank when viewing Personal and Mess tabs across both the POS Khata modal (`pos-mvp`) and the Customer PWA (`askar-khata-pwa`).

**Architecture:** 
1. Add missing backend route aliases (`/api/khata/:id`, `/api/khata/:id/statement`) to `pos-mvp/routes/khata.js` so client requests never return 404.
2. Decouple personal and mess ledger state in `KhataHubModal.tsx` so toggling tabs between **Personal** and **Mess** preserves both transaction arrays in memory and never wipes out entries.
3. Add resilient fallback endpoints to `PersonalStatementView.tsx` and `KhataStatement.jsx` to guarantee sub-millisecond local statement resolution.

**Tech Stack:** Fastify (backend), React 19 / TypeScript, Vite, LibSQL / SQLite (`local.db`), Tailwind CSS.

---

### Task 1: Backend Route Aliases & Dual-Ledger Statement in `pos-mvp/routes/khata.js`

**Files:**
- Modify: `pos-mvp/routes/khata.js:1540-1555`
- Test: `pos-mvp/tests/statement_route_alias.test.mjs`

**Step 1: Write test verifying `/api/khata/:id` and `/api/customers/:id/statement` return 200 with entries**

Create `pos-mvp/tests/statement_route_alias.test.mjs`:
```javascript
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('GET /api/khata/:id alias returns customer statement with entries', async () => {
  const customerId = '8d7e83ad-3072-43e6-8f01-d4c39385ca64'; // RAJEESH NIC
  const res = await fetch(`http://localhost:3000/api/khata/${customerId}`, {
    headers: { 'x-pos-client': 'store-pos', 'x-manager-pin': '1234' }
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.ok(Array.isArray(data.statement));
  assert.ok(data.statement.length > 0, 'Statement array should have transactions');
  assert.ok(data.messGroup !== undefined, 'MessGroup details should be included');
});

test('GET /api/customers/:id/statement returns both personal and mess ledger', async () => {
  const customerId = '8d7e83ad-3072-43e6-8f01-d4c39385ca64';
  const res = await fetch(`http://localhost:3000/api/customers/${customerId}/statement`, {
    headers: { 'x-pos-client': 'store-pos', 'x-manager-pin': '1234' }
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.statement.length >= 30, 'Should return full transaction history');
  assert.ok(data.messGroup?.messLedger?.length > 0, 'Should include communal mess ledger');
});
```

**Step 2: Run test to verify initial failure**

Run: `node --test pos-mvp/tests/statement_route_alias.test.mjs`
Expected: FAIL on `GET /api/khata/:id` with HTTP 404.

**Step 3: Implement route aliases and POS terminal bypass in `pos-mvp/routes/khata.js`**

In `pos-mvp/routes/khata.js`:
1. Register route aliases for `handleGetCustomerStatement`:
   ```javascript
   fastify.get('/api/customers/:id/statement', handleGetCustomerStatement);
   fastify.get('/api/khata/:id', handleGetCustomerStatement);
   fastify.get('/api/khata/:id/statement', handleGetCustomerStatement);
   fastify.get('/api/khata/statement/:id', handleGetCustomerStatement);
   ```
2. Ensure `x-pos-client: store-pos` header automatically grants statement read access without requiring a customer PIN popup.
3. Ensure the returned JSON includes both `statement` (customer's individual entries) and `messGroup.messLedger` (communal room split entries).

**Step 4: Run test to verify it passes**

Run: `node --test pos-mvp/tests/statement_route_alias.test.mjs`
Expected: PASS (2 tests pass).

**Step 5: Commit changes**

```bash
git add pos-mvp/routes/khata.js pos-mvp/tests/statement_route_alias.test.mjs
git commit -m "fix(khata): add /api/khata/:id alias and dual-ledger statement response"
```

---

### Task 2: Fix POS Khata Modal Dual-Ledger State in `KhataHubModal.tsx`

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx:1208-1240, 790-820, 2675-2705`

**Step 1: Inspect and decouple statement state**

In `KhataHubModal.tsx`:
1. Separate customer personal transactions from communal mess transactions:
   ```typescript
   const [personalStatement, setPersonalStatement] = useState<any[]>([]);
   const [messStatement, setMessStatement] = useState<any[]>([]);
   ```
2. In `loadStatement`:
   - When loading by customer ID:
     - Populate `personalStatement` with customer entries (`entries.filter(e => !e.mess_id)`).
     - If `data.messGroup?.messLedger` exists, populate `messStatement` with `data.messGroup.messLedger`.
     - Always set `x-pos-client: store-pos` in fetch headers.
     - If `forceMessMode` is true, set `statementTab = 'MESS'`. Otherwise default to `statementTab = 'PERSONAL'`.
3. In `filteredStatement`:
   - If `statementTab === 'PERSONAL'`, use `personalStatement` (or `statement.filter(e => !e.mess_id)`).
   - If `statementTab === 'MESS'`, use `messStatement` (or `activeMessGroup?.messLedger || statement.filter(e => Boolean(e.mess_id))`).
   - Switching tabs no longer overwrites or empties the other tab.
4. In tab switcher buttons (lines 2676-2699):
   - When clicking `👤 Personal Statement`, ensure `setStatementTab('PERSONAL')` seamlessly shows the cached personal transactions.
   - When clicking `👥 Mess Statement`, ensure `setStatementTab('MESS')` seamlessly shows the cached communal room transactions.

**Step 2: Verify in browser/node**

Run customer statement test against both tabs:
Verify switching between Personal and Mess tabs for customer `RAJEESH NIC` shows 32 personal entries on the Personal tab and 11 room entries on the Mess tab.

**Step 3: Commit changes**

```bash
git add pos-mvp/src/components/KhataHubModal.tsx
git commit -m "fix(pos): decouple personal and mess statement state in KhataHubModal"
```

---

### Task 3: Fix `PersonalStatementView.tsx` Fetch & Scope Filtering

**Files:**
- Modify: `pos-mvp/src/components/PersonalStatementView.tsx:94-116, 215-235, 270-280`

**Step 1: Add robust multi-endpoint fallback in `loadCustomerStatement`**

1. Ensure `fetchFromCandidates` queries in priority order:
   - `/api/customers/${customerId}/statement`
   - `/api/khata/${customerId}`
   - `/api/khata/${customerId}/tab`
2. Include `'x-pos-client': 'store-pos'` and `'x-manager-pin': getManagerPin()` in all candidate headers.
3. Populate `setStatementEntries` with `data.statement || data.transactions || data.entries || data.sales || []`.

**Step 2: Fix `filteredStatement` Scope Filter**

Ensure that:
- `entryScope === 'PERSONAL'` matches items with `!item.mess_id` OR `item.subledger_type === 'PERSONAL'`.
- `entryScope === 'ALL'` displays all card swipes without filtering.

**Step 3: Commit changes**

```bash
git add pos-mvp/src/components/PersonalStatementView.tsx
git commit -m "fix(statement): add resilient endpoint fallback and personal scope filter"
```

---

### Task 4: Fix Customer PWA Statement Resolution in `askar-khata-pwa`

**Files:**
- Modify: `askar-khata-pwa/src/KhataStatement.jsx:505-545`
- Modify: `askar-khata-pwa/src/pages/CustomerTab.jsx:1480-1505`

**Step 1: Add endpoint fallback in `KhataStatement.jsx`**

If `/api/khata/${customerId}` returns an error or empty result:
1. Fall back to `/api/customers/${customerId}/statement`.
2. Fall back to `/api/khata/${customerId}/tab`.
3. Separate personal purchases from room mess splits so selecting "Personal Tab" or "My Mess Share" never displays a blank table.

**Step 2: Commit changes**

```bash
git add askar-khata-pwa/src/KhataStatement.jsx askar-khata-pwa/src/pages/CustomerTab.jsx
git commit -m "fix(pwa): add multi-endpoint fallback and reliable personal/mess filtering"
```

---

### Task 5: End-to-End Verification & Production Build

**Files:**
- Run verification script: `scripts/verify_statement_fix.mjs`

**Step 1: Write and run verification script**

Verify:
1. `GET /api/khata/:id` returns 200 with personal and mess ledger data for RAJEESH NIC.
2. `GET /api/customers/:id/statement` returns 200 for HALAYA (pure personal account).
3. `GET /api/customers/:id/statement` returns 200 for Mohammed Yaseen (`cust_nfc_demo_01`).
4. Build `pos-mvp` to ensure zero TypeScript/JSX errors:
   `npm run build --prefix pos-mvp`

**Step 2: Final commit**

```bash
git add -A
git commit -m "chore: verify statement fix and confirm clean production build"
```
