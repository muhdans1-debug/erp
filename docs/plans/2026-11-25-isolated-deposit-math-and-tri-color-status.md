# Isolated Deposit Math & Clean Colored Text Status Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Isolate physical card deposit money into its own dedicated accounting column across Central Payment, Personal Statement, and PWA Customer Card, without inflating personal grocery balance, and implement the clean colored-text status indicator (`IN CREDIT (DUE)` in red, `HELD IN TRUST` in green, and `NO DEPOSIT` in white/slate, without rounded dots or emoji symbols).

**Architecture:** Maintain strict separation of concerns across three distinct customer financial dimensions: (1) `Personal Tab` (grocery items), (2) `Mess Share` (communal room food), and (3) `Card Deposit` (physical NFC card collateral). Ensure `Total Due = Personal Tab + Mess Share + (Deposit in Credit)`, while deposits in `HELD` status are treated as custodial trust collateral rather than customer debt.

**Tech Stack:** TypeScript, React (Tailwind CSS), Cloudflare Workers (Hono/LibSQL), Turso Cloud SQLite, Capacitor Android Webview.

---

## 1. Mathematical & Accounting Logic Verification

### 1.1 The User's Business Problem
Previously, when an NFC card was issued on credit (`card_deposit_status = 'IN_CREDIT'`, amount = BD 3.000), the BD 3.000 was added directly to `c.balance`, causing `Personal Tab (شخصي)` to display BD 3.000 even if the customer bought zero grocery items. This caused confusion: cashiers and customers could not tell whether the balance was for store items or the card deposit.

### 1.2 Mathematical Proof & Invariants
We define three orthogonal financial components for every customer:
1. $$B_{\text{personal}}$$ (**Personal Tab / شخصي**): Unpaid grocery and individual merchandise purchases.
2. $$B_{\text{mess}}$$ (**Mess Share / حصة الميس**): Attributed share of communal camp mess room expenses.
3. $$D$$ (**Card Deposit / تأمين البطاقة**): Collateral for the physical NFC chip card.

The deposit has three discrete states:
- **`IN_CREDIT` (Red Text)**: Customer was issued the card without upfront payment. The deposit is owed as receivable debt.
  $$\text{Deposit Receivable} = D$$
  $$\text{Deposit in Trust} = 0$$
  $$\text{Total Balance Due} = B_{\text{personal}} + B_{\text{mess}} + D$$
  $$B_{\text{personal}} = \text{Total Balance} - B_{\text{mess}} - D$$
- **`HELD` (Green Text)**: Deposit was paid (either upfront in cash or cleared upon credit debt settlement). The supermarket holds this collateral in trust.
  $$\text{Deposit Receivable} = 0$$
  $$\text{Deposit in Trust} = D$$
  $$\text{Total Balance Due} = B_{\text{personal}} + B_{\text{mess}}$$
  *(Note: $$D$$ is NOT added to Total Due because it has already been paid by the customer!)*
- **`NONE` (White/Slate Text)**: No card deposit on file ($$D = 0$$).
  $$\text{Total Balance Due} = B_{\text{personal}} + B_{\text{mess}}$$

### 1.3 Settlement & Payment Invariants
When a customer settles their debt:
1. **Full Settlement ($$P = \text{Total Due}$$)**:
   - $$B_{\text{personal}} \leftarrow 0$$
   - $$B_{\text{mess}} \leftarrow 0$$
   - If deposit was `IN_CREDIT`, it automatically transitions to `HELD` in trust.
   - New $$\text{Total Due} = 0$$. Deposit status switches to clean Green text: `HELD IN TRUST`.
2. **Partial Settlement ($$P < \text{Total Due}$$)**:
   - Payment clears $$B_{\text{personal}}$$ first, then $$B_{\text{mess}}$$, and finally clears the card deposit into custodial trust.
3. **Refund ($$D \rightarrow 0$$ in Cash)**:
   - Allowed **only** when $$\text{Total Due} = 0$$ and physical NFC card is handed back to cashier.
   - Cash drawer triggers open, refund receipt prints.

---

## 2. Clean Typography & Colored Text Design (Zero Emoji / Rounded Dots)

To ensure a modern, sleek fintech aesthetic on both the PWA and Sunmi terminal, **all circular emoji dots (`🔴`, `🟢`, `⚪`) and bullet shapes are omitted**. Status is communicated purely via clean, high-contrast colored typography and subtle badge borders:

| Deposit Status | Exact Text | Light Mode (POS Terminal) | Dark Mode (PWA Web App) | Typography Style |
| :--- | :--- | :--- | :--- | :--- |
| **`IN_CREDIT`** (Due) | `IN CREDIT (DUE)` | `text-rose-700 bg-rose-50 border-rose-200` | `text-rose-400 bg-rose-950/40 border-rose-800/60` | `font-black text-[11px] tracking-wider uppercase` |
| **`HELD`** (Trust) | `HELD IN TRUST` | `text-emerald-700 bg-emerald-50 border-emerald-200` | `text-emerald-400 bg-emerald-950/40 border-emerald-800/60` | `font-black text-[11px] tracking-wider uppercase` |
| **`NONE`** (None) | `NO DEPOSIT` | `text-slate-500 bg-slate-100 border-slate-200` | `text-slate-400 bg-slate-900 border-slate-800` | `font-bold text-[11px] tracking-wider uppercase` |

---

## 3. Implementation Tasks

### Task 1: Update API & Query Isolation in Cloudflare Edge & Local Server
Ensure `personalBalance` is strictly calculated as `balance - messShare - depositInCredit` so the backend never bundles deposit into personal grocery purchases.

**Files:**
- Modify: `askar-edge-api/src/routes/khata.ts`
- Modify: `pos-mvp/routes/khata.js`

**Step 1: Edge API `khata.ts`**
- In `getKhataCustomers` and `getKhataLedger`:
  ```ts
  const depInCredit = (r.card_deposit_status === 'IN_CREDIT' || r.card_deposit_status === 'DEFERRED_CREDIT' || r.card_deposit_status === 'DEFERRED_PAYDAY')
    ? Number(r.card_deposit_amount || 0)
    : 0;
  const personalBalance = Math.max(0, Number((balance - messShare - depInCredit).toFixed(3)));
  ```
- Pass `depositInCredit`, `card_deposit_status`, and `card_deposit_amount` in customer payload.
- In `handleCustomerStatement`: ensure `customer.personalBalance` deducts `depInCredit`.

**Step 2: Local Server `routes/khata.js`**
- Apply identical `personalBalance` formula.

---

### Task 2: Central Payment UI — Separate Column & Clean Colored Text
Provide a dedicated column/box for `Card Deposit` in the customer card grid, so `Personal Tab` shows only grocery purchases, and deposit is displayed in its own container with clean colored text.

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx`

**Step 1: Mathematical helpers in `KhataHubModal.tsx`**
- Update `getPersonalBal(c)` to subtract `depositInCredit`:
  ```ts
  const getPersonalBal = (c: any) => {
    if (!c) return 0;
    const depInCredit = (c.card_deposit_status === 'IN_CREDIT' || c.card_deposit_status === 'DEFERRED_CREDIT' || c.card_deposit_status === 'DEFERRED_PAYDAY')
      ? Number(c.card_deposit_amount || c.depositAmount || 0)
      : 0;
    const total = Number(c.currentBalance ?? c.balance ?? 0);
    const mess = getMessBal(c);
    return Math.max(0, Number((total - mess - depInCredit).toFixed(3)));
  };
  ```

**Step 2: Customer List Card Badging & Stat Grid**
- Badge in top row:
  - If `IN_CREDIT`: `<span className="px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider bg-rose-50 border border-rose-200 text-rose-700">IN CREDIT (DUE): BD {depAmt.toFixed(3)}</span>`
  - If `HELD`: `<span className="px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider bg-emerald-50 border border-emerald-200 text-emerald-700">HELD IN TRUST: BD {depAmt.toFixed(3)}</span>`
  - If `NONE`: `<span className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-slate-100 border border-slate-200 text-slate-500">NO DEPOSIT</span>`
- Stat Box Grid:
  Render 4 columns (or 5 if mess exists):
  `[ Personal Tab (شخصي) ]` | `[ My Mess Share ]` | `[ Card Deposit (تأمين) ]` | `[ Total Due (الإجمالي) ]`
  - In `Card Deposit`:
    Displays amount `BD {depAmt.toFixed(3)}` with clean colored text: `IN CREDIT (DUE)` (red) / `HELD IN TRUST` (green) / `NO DEPOSIT` (white/slate).

**Step 3: Selected Customer Profile & Payment Flip Screen**
- Provide the same isolated `Card Deposit` column in the profile header bar alongside `Personal Tab` and `Mess Share`.

---

### Task 3: Personal Statement View — Dedicated Deposit Stat & Row Distinction
Separate deposit from grocery ledger lines in the statement view.

**Files:**
- Modify: `pos-mvp/src/components/KhataHubModal.tsx`

**Step 1: Statement Summary Header**
- Add a dedicated summary metric card at the top of Personal Statement:
  - `Personal Tab Grocery Debt: BD X.XXX`
  - `Card Security Deposit: BD X.XXX` (with clean colored text status indicator)
  - `Total Outstanding Due: BD X.XXX`

**Step 2: Statement Ledger Rows**
- When rendering entries with type `DEPOSIT_DEFERRED`, `DEPOSIT_COLLECTED`, or `DEPOSIT_CUSTODIAL`:
  - Tag row with badge `[ Card Deposit ]` instead of generic `Sale` or `Payment`.

---

### Task 4: PWA App Customer Card & Statement (`CustomerStatementPage.tsx`)
Showcase the isolated deposit and clean colored text on the customer's mobile self-service web app without rounded dots or emoji.

**Files:**
- Modify: `pos-mvp/src/pages/CustomerStatementPage.tsx`

**Step 1: Customer Profile Header**
- Display clean colored text badge directly on the personal card:
  - `IN CREDIT (DUE)` in Red: `text-rose-400 font-black tracking-wide border border-rose-500/40 bg-rose-500/10 px-2.5 py-0.5 rounded-lg`
  - `HELD IN TRUST` in Green: `text-emerald-400 font-black tracking-wide border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 rounded-lg`
  - `NO DEPOSIT` in White/Slate: `text-slate-400 font-bold tracking-wide border border-slate-700 bg-slate-800/60 px-2.5 py-0.5 rounded-lg`
  - Amount displayed next to status (e.g. `BD 3.000`).

**Step 2: Wallet Breakdown Panel**
- In the Sub-Ledger Wallet Attribution Panel:
  - Personal Tab: strictly `personalOutstanding` (minus deposit in credit).
  - Dedicated Card: `Card Security Deposit (تأمين البطاقة)` showing amount and clean colored text status badge.
  - Settle button targets the exact correct balance.

---

### Task 5: Deploy Edge API & Build/Package/Install on Sunmi
Deploy the changes to Cloudflare Workers and build/push the updated APK to the Sunmi D2mini terminal.

**Commands:**
1. Deploy Edge API: `cd askar-edge-api && npm run deploy`
2. Build Vite Frontend: `cd pos-mvp && npm run build`
3. Package APK: `.\build_and_package_apk.ps1`
4. Install on Sunmi: `.\push_sunmi_adb.ps1`
5. Verification via ADB screenshot and DevTools inspect.

---

## 4. Verification Checkpoints & Acceptance Criteria

1. **Clean Typography Verification**:
   - Zero emoji dots (`🔴`, `🟢`, `⚪`) in the status indicators.
   - PWA and Sunmi screens render clean, bold colored typography (`IN CREDIT (DUE)`, `HELD IN TRUST`, `NO DEPOSIT`).
2. **Customer Esa Test**:
   - `Personal Tab (شخصي)` displays **BD 0.000** (NOT BD 3.000).
   - `Card Deposit (تأمين)` displays **BD 3.000** with **`IN CREDIT (DUE)`** in red text.
   - `Total Due (الإجمالي)` displays **BD 3.000**.
3. **Personal Statement**:
   - Summary bar clearly separates Grocery Purchases from Card Deposit.
4. **PWA Mobile Card**:
   - Digital statement reflects the same isolated deposit and clean colored text badge.
5. **Sunmi Terminal Screen**:
   - Verified live with screenshots captured from `DM07221L40379`.
