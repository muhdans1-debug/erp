# Smart Allocation System & Account Safeguards Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Build a mathematically deterministic proportional allocation engine and strict subledger isolation safeguards so that partial mess payments distribute fairly across mess groups without account drift, and each account type (Personal, Mess Rooms, Cash Advance, Deposit) is completely isolated and safeguarded against negative balances or cross-account leakage.

**Architecture:** 
A centralized, shared allocation module `calculateProportionalMessAllocation` will be implemented and used identically on both the client (`pos-mvp/src/utils/khataAllocation.ts`) and server (`pos-mvp/services/khataAllocationService.js`). When a customer is in multiple mess groups and makes a partial payment (such as 25% / a quarter) towards "My Mess Share":
1. If a specific room is selected (`selectedPaymentMessId !== null`), 100% of the payment routes to that room.
2. If "All Mess Shares" is selected (`selectedPaymentMessId === null`), the payment is distributed across all active mess debts strictly proportional to each room's debt ratio ($D_i / D_{\text{total}}$), with exact 3-decimal millieme rounding reconciliation.
3. If an overpayment occurs beyond total mess debt, all mess debts are capped at 0.000 BD, and the surplus is redirected to the customer's Personal Tab Advance Credit (`subledger_type: 'PERSONAL', mess_id: NULL`), guaranteeing that mess room grocery debts can never become negative.
4. The cashier UI in `KhataHubModal.tsx` provides live preview pills showing the exact fils breakdown across rooms in real time as the cashier types or clicks quick percentage presets (`[25%]`, `[50%]`, `[100%]`).

**Tech Stack:** Fastify, SQLite (local.db via LibSQL), TypeScript / React 18, Tailwind CSS, Turso Cloud client.

---

### Task 1: Core Proportional Allocation Engine & Mathematical Test Suite

**Files:**
- Create: `pos-mvp/services/khataAllocationService.js` (Server ES Module)
- Create: `pos-mvp/src/utils/khataAllocation.ts` (Client TypeScript Module)
- Test: `pos-mvp/tests/khata_allocation.test.mjs`

**Step 1: Write the failing unit test**

Create `pos-mvp/tests/khata_allocation.test.mjs`:
```javascript
import assert from 'node:assert/strict';
import { calculateProportionalMessAllocation } from '../services/khataAllocationService.js';

console.log('Testing calculateProportionalMessAllocation...');

// Scenario A: Ashraf scenario (Lkjh: 0.300 BD, Camp: 0.167 BD, Total: 0.467 BD)
// Paying 25% (quarter): 0.467 * 0.25 = 0.117 BD (rounded)
const messes = [
  { id: 'mess_camp', name: 'Camp', bal: 0.167 },
  { id: 'mess_lkjh', name: 'Lkjh', bal: 0.300 }
];

const result = calculateProportionalMessAllocation(0.117, messes);
assert.equal(result.totalAllocated, 0.117);
assert.equal(result.allocations['mess_lkjh'], 0.075); // 0.300 / 0.467 * 0.117 = ~0.0751
assert.equal(result.allocations['mess_camp'], 0.042); // 0.167 / 0.467 * 0.117 = ~0.0418
assert.equal(result.surplusToPersonal, 0);

// Scenario B: Overpayment (Paying 1.000 BD when debt is 0.467 BD)
const overResult = calculateProportionalMessAllocation(1.000, messes);
assert.equal(overResult.totalAllocated, 0.467);
assert.equal(overResult.allocations['mess_lkjh'], 0.300);
assert.equal(overResult.allocations['mess_camp'], 0.167);
assert.equal(overResult.surplusToPersonal, 0.533); // 1.000 - 0.467 = 0.533

console.log('All allocation tests passed!');
```

**Step 2: Run test to verify it fails**

Run: `node pos-mvp/tests/khata_allocation.test.mjs`
Expected: FAIL (`Cannot find module '../services/khataAllocationService.js'`)

**Step 3: Implement `khataAllocationService.js` and `khataAllocation.ts`**

Implement deterministic proportional allocation with 3-decimal rounding and remainder reconciliation onto the largest balance:
```javascript
/**
 * Deterministically allocate a payment across multiple mess room debts.
 * @param {number} amount Payment amount in BHD
 * @param {Array<{ id: string, bal: number }>} messes Active mess debts
 * @returns {{ allocations: Record<string, number>, totalAllocated: number, surplusToPersonal: number, remainingDebt: Record<string, number> }}
 */
export function calculateProportionalMessAllocation(amount, messes) {
  const cleanAmount = Math.max(0, parseFloat(Number(amount || 0).toFixed(3)));
  const activeMesses = (messes || [])
    .filter(m => Number(m.bal || 0) > 0)
    .map(m => ({ id: m.id, bal: parseFloat(Number(m.bal).toFixed(3)) }));

  const totalMessDebt = parseFloat(activeMesses.reduce((sum, m) => sum + m.bal, 0).toFixed(3));

  if (activeMesses.length === 0 || cleanAmount <= 0) {
    return {
      allocations: {},
      totalAllocated: 0,
      surplusToPersonal: cleanAmount,
      remainingDebt: activeMesses.reduce((acc, m) => ({ ...acc, [m.id]: m.bal }), {})
    };
  }

  // Case 1: Overpayment or Exact Payment
  if (cleanAmount >= totalMessDebt) {
    const allocations = {};
    const remainingDebt = {};
    for (const m of activeMesses) {
      allocations[m.id] = m.bal;
      remainingDebt[m.id] = 0;
    }
    const surplusToPersonal = parseFloat((cleanAmount - totalMessDebt).toFixed(3));
    return {
      allocations,
      totalAllocated: totalMessDebt,
      surplusToPersonal,
      remainingDebt
    };
  }

  // Case 2: Partial Payment (Proportional Distribution)
  const allocations = {};
  const remainingDebt = {};
  let distributedSum = 0;
  let largestDebtMessId = activeMesses[0].id;
  let maxDebt = -1;

  for (const m of activeMesses) {
    if (m.bal > maxDebt) {
      maxDebt = m.bal;
      largestDebtMessId = m.id;
    }
    const ratio = m.bal / totalMessDebt;
    const rawPortion = cleanAmount * ratio;
    const allocated = parseFloat(rawPortion.toFixed(3));
    allocations[m.id] = allocated;
    distributedSum = parseFloat((distributedSum + allocated).toFixed(3));
  }

  // Reconcile rounding remainder (typically ±0.001 BD) to the mess with largest debt
  const remainder = parseFloat((cleanAmount - distributedSum).toFixed(3));
  if (remainder !== 0 && largestDebtMessId) {
    allocations[largestDebtMessId] = parseFloat((allocations[largestDebtMessId] + remainder).toFixed(3));
  }

  // Calculate remaining room debts
  for (const m of activeMesses) {
    remainingDebt[m.id] = Math.max(0, parseFloat((m.bal - (allocations[m.id] || 0)).toFixed(3)));
  }

  return {
    allocations,
    totalAllocated: cleanAmount,
    surplusToPersonal: 0,
    remainingDebt
  };
}
```

**Step 4: Run test to verify it passes**

Run: `node pos-mvp/tests/khata_allocation.test.mjs`
Expected: `All allocation tests passed!`

---

### Task 2: Backend Smart Allocation & Multi-Account Safeguards

**Files:**
- Modify: `pos-mvp/routes/khata.js:2648-2745`

**Step 1: Integrate `calculateProportionalMessAllocation` into `routes/khata.js`**

1. Import `calculateProportionalMessAllocation` from `../services/khataAllocationService.js`.
2. In Case 2 of `handleCustomerSettle` (`isExplicitMess || (targetMessId && targetMessId !== 'ALL_MESSES')`):
   - **Branch 2A: Specific Mess Target** (e.g. `targetMessId === 'mess_camp'`):
     - Allocate up to `targetMessDebt`.
     - Surplus goes to personal advance credit.
     - Other mess accounts are 100% untouched.
   - **Branch 2B: Proportional Multi-Mess Allocation** (`targetMessId === null` / All Messes):
     - Run `calculateProportionalMessAllocation(settleAmount, activeMesses)`.
     - For each mess $i$ with `allocations[m.id] > 0`:
       - Insert a `KhataLedger` payment row for that specific mess room:
         `amount: -allocations[m.id]`, `subledger_type: 'MESS_SHARE'`, `mess_id: m.id`.
       - Record in `OutboxEvent` and push to `insertedLedgerEntries`.
     - If `surplusToPersonal > 0`:
       - Insert `subledger_type: 'PERSONAL', mess_id: NULL, reference: '${payRef} (Personal Advance Credit)'`.
       - Record in `OutboxEvent` and push to `insertedLedgerEntries`.
3. Invariant check: Verify that neither branch can ever create a negative balance in any mess room.

**Step 2: Verification with Test Suite**

Run: `node pos-mvp/scripts/test_settlement_invariants.mjs`
Expected: All scenarios pass.

---

### Task 3: Cashier UI Proportional Preview & Quick Partial Presets in `KhataHubModal.tsx`

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx:1500-1535, 2190-2245`

**Step 1: Integrate Client-Side Proportional Allocation**

1. Import `calculateProportionalMessAllocation` in `KhataHubModal.tsx`.
2. In `executeSettlement`:
   - Replace lines 1522-1529 (the sequential subtraction loop) with `calculateProportionalMessAllocation(amountNum, selectedCustomer.messes)`.
   - Update `updatedMesses` using the computed `remainingDebt` map.
   - This ensures client-side optimistic balance matches backend output to the exact fils.

**Step 2: Add Quick Partial Percentage Presets for Mess Share**

When `paymentTarget === 'MESS'` and customer has mess debt:
Add quick preset buttons above the numpad:
- `[1/4 (25%)]`: sets payAmount to `(totalMessDebt * 0.25).toFixed(3)`.
- `[1/2 (50%)]`: sets payAmount to `(totalMessDebt * 0.50).toFixed(3)`.
- `[Full (100%)]`: sets payAmount to `totalMessDebt.toFixed(3)`.

**Step 3: Add Live Allocation Preview Pill**

Below the payment amount input, when `paymentTarget === 'MESS'` and `selectedCustomer.messes.length > 1`:
Render a live allocation breakdown pill:
```tsx
{paymentTarget === 'MESS' && !selectedPaymentMessId && selectedCustomer.messes?.length > 1 && amountNum > 0 && (
  <div className="bg-indigo-50/80 border border-indigo-200 rounded-lg p-2.5 flex items-center justify-between text-xs">
    <div className="flex items-center gap-1.5 font-bold text-indigo-900">
      <Scale size={14} className="text-indigo-600" />
      <span>Smart Proportional Split:</span>
    </div>
    <div className="flex items-center gap-2 font-mono font-black text-indigo-700">
      {selectedCustomer.messes.map((m: any) => {
        const alloc = previewAllocations[m.id] || 0;
        return (
          <span key={m.id} className="bg-white/80 px-2 py-0.5 rounded border border-indigo-200">
            {m.group_name || m.name}: -{alloc.toFixed(3)} BD
          </span>
        );
      })}
    </div>
  </div>
)}
```

---

### Task 4: Offline Settlement Queue Target Metadata Protection

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx:1620-1650`
- Modify: `pos-mvp/src/utils/offlineSync.ts:180-220`

**Step 1: Ensure offline queue stores and syncs `paymentTarget` and `targetMessId`**

Verify that:
1. `saveOfflineKhataSettlement` payload contains `paymentTarget` and `targetMessId`.
2. When `offlineSync.ts` pushes offline payments to the server, it preserves `paymentTarget` and `messId`.
3. If an offline payment had no `targetMessId`, the server uses proportional allocation, never sequential waterfall.

---

### Task 5: End-to-End Simulation Test Suite

**Files:**
- Create: `pos-mvp/scripts/test_smart_allocation.mjs`

**Step 1: Write and run full multi-mess simulation**

Create an automated test simulating:
1. Customer with 2 mess rooms: Room A (`0.300 BD`), Room B (`0.167 BD`), Personal (`30.750 BD`).
2. Quarter Payment (`0.117 BD`):
   - Verify Room A decreases by `0.075 BD` to `0.225 BD`.
   - Verify Room B decreases by `0.042 BD` to `0.125 BD`.
   - Verify Personal is `30.750 BD`.
   - Verify no balance drifting occurs upon re-querying API.
3. Single Room Targeted Payment (`0.100 BD` on Room B):
   - Verify Room B decreases by `0.100 BD`.
   - Verify Room A is 100% untouched.
   - Verify Personal is 100% untouched.
4. Overpayment Test (`1.000 BD` on `0.350 BD` mess debt):
   - Verify Room A and Room B become `0.000 BD`.
   - Verify remaining `0.650 BD` is credited to Personal tab advance.
   - Verify neither room has negative balance.

---

### Invariant Checklist (Verification Matrix)

| Invariant | Condition | Enforcement Point |
| :--- | :--- | :--- |
| **I1: Zero Negative Mess Rooms** | $S_i \ge 0$ for all rooms | Allocation engine caps room reduction at $D_i$. Surplus routes to Personal Tab. |
| **I2: No Account Drift** | Partial mess payment divides proportionally | $A_i = \text{round}_3(P \times \frac{D_i}{D_{\text{total}}})$. Client and server use identical formula. |
| **I3: Personal Isolation** | Paying Personal Tab only reduces personal debt | Case 1 enforces `mess_id = NULL, subledger_type = 'PERSONAL'`. Mess shares 100% untouched. |
| **I4: Targeted Mess Isolation** | Paying specific room only reduces that room | Case 2A enforces `mess_id = targetMessId`. Other mess shares 100% untouched. |
| **I5: Zero Phantom Duplication** | No ghost summary rows mirrored to Turso | `handleCustomerSettle` only mirrors genuine rows in `insertedLedgerEntries`. |
