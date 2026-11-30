# POS New Customer Automatic WhatsApp Onboarding Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Automatically send an official Meta WhatsApp onboarding message with a digital Khata card link (`https://askar-khata-pwa.vercel.app/tab/{customerId}`) whenever a new customer is enrolled at the POS terminal or admin dashboard.

**Architecture:** 
1. Add phone number collection to the POS Quick Enrollment modal (`CustomerEnrollmentModal.tsx`) and pass it through `CheckoutScreen.tsx`.
2. Connect `sendOnboardingMessage` to the customer creation endpoints in both Cloudflare Edge API (`askar-edge-api/src/routes/khata.ts`) and Local Fastify backend (`pos-mvp/routes/khata.js`).
3. Dispatch the approved Meta Utility template `layali_onboarding` (`[CustomerName, PwaLink]`) asynchronously via Cloudflare `c.executionCtx.waitUntil()` so the checkout terminal never lags.
4. Log every onboarding dispatch into `WhatsAppMessageLog` to feed live telemetry into the Admin Dashboard.

**Tech Stack:** React, TypeScript, Fastify, Cloudflare Workers (Hono + LibSQL/Turso), Meta WhatsApp Cloud API v21.0.

---

### Task 1: Add Phone Input to POS Quick Customer Enrollment Modal

**Files:**
- Modify: `pos-mvp/src/components/CustomerEnrollmentModal.tsx:4-25, 39-46, 67-88, 160-220`
- Modify: `pos-mvp/src/pages/CheckoutScreen.tsx:5378-5415`

**Step 1: Update CustomerEnrollmentModal interface and state**
Add `phone?: string` to `onCreateCustomer` signature in `CustomerEnrollmentModalProps`.
Add `const [newCustPhone, setNewCustPhone] = useState('');` state hook.

**Step 2: Add Phone Number input field in CustomerEnrollmentModal UI**
Insert a dedicated phone input with Bahrain flag prefix `🇧🇭 +973` or international format support directly below the Customer Name field:
```tsx
<div style={{ marginBottom: '14px' }}>
  <label style={{ display: 'block', fontSize: '11px', fontWeight: 'bold', color: '#64748B', textTransform: 'uppercase', marginBottom: '6px' }}>
    WhatsApp / Mobile (for Digital Card & Receipts)
  </label>
  <div style={{ display: 'flex', alignItems: 'center', background: '#0F172A', border: '1px solid #334155', borderRadius: '8px', padding: '0 10px' }}>
    <span style={{ fontSize: '12px', color: '#94A3B8', marginRight: '6px', userSelect: 'none' }}>🇧🇭 +973</span>
    <input
      type="tel"
      placeholder="3341XXXX"
      value={newCustPhone}
      onChange={(e) => setNewCustPhone(e.target.value.replace(/[^0-9]/g, '').slice(0, 8))}
      style={{
        flex: 1,
        background: 'transparent',
        border: 'none',
        color: '#F8FAFC',
        fontSize: '14px',
        padding: '10px 0',
        outline: 'none',
        fontFamily: 'monospace'
      }}
    />
  </div>
</div>
```

**Step 3: Update `handleCreate` to forward normalized phone**
Format phone to full E.164 (`+973` prefix for 8-digit Bahrain numbers):
```tsx
const cleanPhone = newCustPhone.trim() ? (newCustPhone.startsWith('973') ? `+${newCustPhone}` : `+973${newCustPhone}`) : undefined;
```
Pass `cleanPhone` to `onCreateCustomer`.

**Step 4: Update `CheckoutScreen.tsx` to send phone in payload**
In `CheckoutScreen.tsx` (line ~5379), update `onCreateCustomer` callback to accept `phone`:
```tsx
onCreateCustomer={async (name, phone, cardUid, previousBalance, cardDepositAmount, cardType, paydayDayOfMonth, depositPaymentMode) => {
  // Pass phone: phone || undefined in body
}}
```

**Step 5: Verify build**
Run: `npm run build --prefix pos-mvp`
Expected: PASS with 0 TypeScript/Vite errors.

**Step 6: Commit**
```bash
git add pos-mvp/src/components/CustomerEnrollmentModal.tsx pos-mvp/src/pages/CheckoutScreen.tsx
git commit -m "feat(pos): add WhatsApp phone number input to quick customer enrollment modal"
```

---

### Task 2: Wire Auto-Onboarding to Cloudflare Edge API Customer Creation

**Files:**
- Modify: `askar-edge-api/src/routes/khata.ts:1-25, 2520-2540`
- Test: `askar-edge-api/tests` or PowerShell curl verification

**Step 1: Import sendOnboardingMessage in khata.ts**
In `askar-edge-api/src/routes/khata.ts`:
```ts
import { sendOnboardingMessage } from './whatsapp';
```

**Step 2: Trigger onboarding message in background after customer creation**
In `khataRouter.post('/customers', ...)` around line 2520 (after `await db.batch(statements, 'write');`):
```ts
// Asynchronously dispatch WhatsApp Onboarding template message (Message 1 of 2)
if (phone && String(phone).trim().length >= 7) {
  const onboardingTask = sendOnboardingMessage(c.env, db, {
    id,
    name,
    phone,
    balance: totalStartingBalance
  }).catch((err: any) => {
    console.error(`⚠️ [WhatsApp Onboarding Failed for ${name} (+${phone})]:`, err?.message || err);
  });

  if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
    c.executionCtx.waitUntil(onboardingTask);
  }
}
```

**Step 3: Deploy updated Edge API to Cloudflare**
Run: `cd askar-edge-api && npx wrangler deploy`
Expected: Successfully deployed to `https://askar-edge-api.layali-askar-pos.workers.dev`.

**Step 4: Verify with test API call**
Run a test customer creation with a test phone or mock:
```powershell
Invoke-RestMethod -Uri "https://askar-edge-api.layali-askar-pos.workers.dev/api/customers" -Method Post -Headers @{"x-manager-pin"="1234"} -Body '{"name":"Auto Onboard Test","phone":"+97333419279","initialBalance":0}' -ContentType "application/json"
```
Verify customer created and message logged in `https://askar-edge-api.layali-askar-pos.workers.dev/api/whatsapp/analytics`.

**Step 5: Commit**
```bash
git add askar-edge-api/src/routes/khata.ts
git commit -m "feat(edge-api): automatically trigger WhatsApp onboarding message on customer creation"
```

---

### Task 3: Ensure Local POS Backend (pos-mvp) Mirrors and Triggers Onboarding

**Files:**
- Modify: `pos-mvp/routes/khata.js:2302-2308`
- Modify: `pos-mvp/services/whatsappService.js:365-430`

**Step 1: Verify phone normalization in pos-mvp `sendOnboardingMessage`**
Ensure that any 8-digit phone numbers without `+973` or with local formatting are auto-normalized to `+973XXXXXXXX` before calling Meta Graph API.

**Step 2: Add idempotency check in `sendOnboardingMessage`**
Check `WhatsAppMessageLog` to ensure onboarding message isn't sent twice if both local and cloud events trigger for the same customer:
```js
const existingLog = await db.execute({
  sql: `SELECT id FROM WhatsAppMessageLog WHERE customerId = ? AND messageType = 'ONBOARDING' AND status IN ('SENT', 'DELIVERED', 'READ') LIMIT 1`,
  args: [customerId]
});
if (existingLog.rows && existingLog.rows.length > 0) {
  console.log(`ℹ️ [WhatsApp Onboarding] Customer "${custName}" already received onboarding message. Skipping.`);
  return { success: true, skipped: true, reason: 'ALREADY_ONBOARDED' };
}
```

**Step 3: Verify local route tests**
Run: `node -e "import('./pos-mvp/services/whatsappService.js').then(m => console.log(typeof m.sendOnboardingMessage))"`
Expected: prints `function`.

**Step 4: Commit**
```bash
git add pos-mvp/routes/khata.js pos-mvp/services/whatsappService.js
git commit -m "feat(pos-backend): ensure idempotent WhatsApp onboarding dispatch on customer creation"
```

---

### Task 4: Verify Full End-to-End Flow on Sunmi POS & Cloud

**Files:**
- Test UI: Quick Customer Enrollment modal in POS Checkout
- Test UI: Khata Hub Modal in POS
- Verify: WhatsApp Message received & logged in Admin Dashboard Telemetry

**Step 1: Test customer creation from POS Quick Enrollment modal**
1. Open POS Checkout screen.
2. Tap "Party / Khata" -> Tap "Add New Customer".
3. Enter Name: "Test POS Customer", Mobile: "33419279", Balance: "0".
4. Tap "Save".
5. Verify customer appears in the list.

**Step 2: Inspect WhatsApp delivery and Telemetry**
1. Check customer's WhatsApp for message:
   `Dear customer Test POS Customer, your Layali Cold Store account is ready. You can view your digital card here: https://askar-khata-pwa.vercel.app/tab/...`
2. Open Admin Dashboard -> WhatsApp Analytics.
3. Confirm the new message appears with status `SENT` and valid `wamid` ID.
