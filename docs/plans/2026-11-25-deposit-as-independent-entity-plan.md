# Card Security Deposit as an Independent Financial Entity: Complete Audit & Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Establish Card Security Deposit as a first-class, isolated financial entity across Cloudflare Edge API, POS (`pos-mvp`), PWA (`askar-khata-pwa`), and Backoffice Dashboard (`askar-admin-dashboard`), ensuring 100% mathematical independence from Personal Tab grocery debt and Communal Mess shares.

**Architecture:** Implement a strict **Three-Pillar Subledger Accounting Model** ($B_{\text{total\_due}} = B_{\text{personal}} + B_{\text{mess}} + D_{\text{in\_credit}}$) where each financial entity operates with its own ledger types, lifecycle transitions, settlement targets, and UI representations. Completely eradicate cross-contamination where unpaid deposit debt masqueraded as personal grocery debt or where partial payments prematurely cleared deposit liabilities.

**Tech Stack:** TypeScript, SQLite / Cloudflare D1 (Turso libSQL), Fastify Node.js POS backend, React (Vite / Tailwind CSS), Playwright E2E, Sunmi D2mini hardware POS.

---

## 1. Mathematical Analysis & Root-Cause Audit of Previous Math Flaws

### 1.1 The Mathematical Model
Under the perfected Khata accounting system, every customer account is partitioned into 3 orthogonal financial pillars:

$$\mathbf{B}_{\text{total\_due}} = \mathbf{B}_{\text{personal}} + \mathbf{B}_{\text{mess}} + \mathbf{D}_{\text{in\_credit}}$$

Where:
1. $\mathbf{B}_{\text{personal}}$: Pure private grocery purchases and personal cash advances.
2. $\mathbf{B}_{\text{mess}}$: Communal cooking / camp room expense shares split equally among room members.
3. $\mathbf{D}_{\text{in\_credit}}$: Card security deposit liability owed by the customer to the store ($BD\ 3.000$ if status is `IN_CREDIT`, else $0.000$).

### 1.2 Mathematical Flaws Discovered in Current Codebase

| Flaw # | Location | Root Cause | Mathematical Impact |
| :--- | :--- | :--- | :--- |
| **Flaw 1** | `askar-edge-api/src/routes/khata.ts` (lines 947, 962) & `pos-mvp/routes/khata.js` (lines 3112, 3116) | `SELECT ... WHERE type NOT IN ('CARD_DEPOSIT') AND subledger_type NOT IN ('DEPOSIT')` does **not** exclude `DEPOSIT_DEFERRED` | When a customer takes a card on credit (`subledger_type = 'DEPOSIT_DEFERRED'`), the query classifies the $BD\ 3.000$ deposit as **personal grocery debt** ($pDebt = 3.000$). |
| **Flaw 2** | `askar-edge-api/src/routes/khata.ts` (lines 1094-1115) | Edge API settlement unconditionally updates `card_deposit_status = 'HELD'` on **any** payment, regardless of target or amount | If a customer owes $BD\ 10.000$ groceries + $BD\ 3.000$ deposit and makes a partial payment of $BD\ 5.000$ toward groceries, the deposit is prematurely marked `HELD`. Then $depInCredit$ drops to $0.000$, causing $B_{\text{personal}} = 8.000 - 0 = \mathbf{8.000}$ instead of $5.000$! Deposit debt is transformed into grocery debt. |
| **Flaw 3** | `askar-edge-api/src/routes/khata.ts` (lines 2147-2163) & `pos-mvp/routes/khata.js` (`handleDepositCollect`) | Collecting cash at the counter inserts a ledger row with `amount = 0` without reconciling the original `+3.000` deferred charge | The $+3.000$ deferred charge remains in the ledger sum, while status flips to `HELD`. $depInCredit$ becomes $0$, so $B_{\text{personal}}$ inflates by $BD\ 3.000$ despite the customer having handed over cash! |
| **Flaw 4** | `pos-mvp/src/components/KhataHubModal.tsx` (lines 1610, 1637, 1641, 1671) | Optimistic `newTotal = Number((newPersonal + newMess).toFixed(3))` completely drops $depInCredit$ | When cashier settles personal or mess debt, the local POS UI temporarily wipes out the $BD\ 3.000$ deposit until background refetch occurs. |
| **Flaw 5** | `pos-mvp/src/components/KhataHubModal.tsx` (lines 2095-2260) | Settlement panel lacks a `DEPOSIT` payment target button | Cashier has buttons for `Personal Tab`, `My Mess Share`, `Full Mess Room`, and `Total Account`, but cannot target and settle `Deposit` directly via keypad. |
| **Flaw 6** | `askar-admin-dashboard/src/ManagerDashboard.tsx` (lines 2505-2580) | Table only has an `Outstanding Debt` column without decomposing into Personal, Mess, and Deposit | Backoffice manager cannot see if a customer's debt is groceries, camp mess, or an uncollected card deposit, and cannot see deposit lifecycle status. |

---

## 2. Target Architecture: Deposit as a First-Class Independent Entity

### 2.1 Strict Invariants for the 3 Entities
1. **Personal Isolation Invariant**:
   A payment with `paymentTarget = 'PERSONAL'` strictly reduces $B_{\text{personal}}$. It must NEVER touch $B_{\text{mess}}$ and must NEVER alter $D_{\text{deposit}}$ or its status.
2. **Mess Isolation Invariant**:
   A payment with `paymentTarget = 'MESS'` or `'MESS_GROUP'` strictly reduces $B_{\text{mess}}$. It must NEVER touch $B_{\text{personal}}$ and must NEVER alter $D_{\text{deposit}}$ or its status.
3. **Deposit Isolation Invariant**:
   A payment with `paymentTarget = 'DEPOSIT'` strictly settles the deposit from `IN_CREDIT` to `HELD`. It must NEVER touch $B_{\text{personal}}$ and must NEVER touch $B_{\text{mess}}$.
4. **Waterfall Invariant (`paymentTarget = 'TOTAL'`)**:
   Total account payment allocates deterministically:
   $$\text{Step 1: } p = \min(B_{\text{personal}}, \text{amount})$$
   $$\text{Step 2: } m = \min(B_{\text{mess}}, \text{amount} - p)$$
   $$\text{Step 3: } d = \min(D_{\text{in\_credit}}, \text{amount} - p - m)$$
   Deposit transitions from `IN_CREDIT` to `HELD` **if and only if** $d \ge D_{\text{amt}}$ (i.e. the payment covered personal debt, mess debt, AND the full deposit).

---

## 3. Implementation Tasks Breakdown

### Phase 1: Edge API & POS Backend Engine Refactoring
- **Task 1.1**: Fix Query Subledger Isolation in Edge API (`askar-edge-api/src/routes/khata.ts`) & Local Backend (`pos-mvp/routes/khata.js`) to exclude `DEPOSIT_DEFERRED` from personal debt queries.
- **Task 1.2**: Implement `paymentTarget: 'DEPOSIT'` in settlement endpoints.
- **Task 1.3**: Fix `handleDepositCollect` cash deposit reconciliation to insert `-3.000` payment entry when settling a deferred deposit.
- **Task 1.4**: Update NFC card lookup and customer statement endpoints to decompose into 3 separate entities.

### Phase 2: POS Terminal (`pos-mvp`) Enhancements
- **Task 2.1**: Add `paymentTarget = 'DEPOSIT'` support to `KhataHubModal.tsx` keypad and clickable Card Deposit card.
- **Task 2.2**: Fix optimistic calculation `newTotal = Number((newPersonal + newMess + depInCredit).toFixed(3))`.
- **Task 2.3**: Ensure 4-column decomposition (`Personal Tab` | `Mess Share` | `Card Deposit` | `Total Due`) in central Khata Hub table.

### Phase 3: PWA Customer App (`askar-khata-pwa`) Enhancements
- **Task 3.1**: Render Card Security Deposit as an independent entity card with clean colored typography (`IN CREDIT (DUE)` in red, `HELD IN TRUST` in green, `NO DEPOSIT` in slate/white; no dots).
- **Task 3.2**: Provide BenefitPay quick payment for deposit liability.

### Phase 4: Backoffice Dashboard (`askar-admin-dashboard`) Enhancements
- **Task 4.1**: Upgrade Khata Ledgers table to display separate columns for `Personal Tab`, `Mess Share`, `Card Deposit` (with tri-color status), and `Total Due`.
- **Task 4.2**: Upgrade Customer Statement Modal header to display 3-entity financial breakdown and provide deposit collection/refund controls.

---

## 4. Verification & Testing Matrix
1. **Mathematical Unit Tests**: Run tests for zero-fils drift across all 3 entities.
2. **Settlement Invariant Verification**: Verify partial personal payment leaves deposit status and amount 100% untouched.
3. **Live Sunmi Terminal Check**: Inspect screen on Sunmi D2mini POS (`DM07221L40379`).
4. **Live PWA Check**: Verify statement unlock and card rendering via Playwright.
5. **Backoffice Dashboard Check**: Verify manager dashboard Khata columns.
