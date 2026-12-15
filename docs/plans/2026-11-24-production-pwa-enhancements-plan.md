# Production PWA Enhancements Implementation Plan

> **Scope Boundary**: All modifications remain strictly confined to `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`. `CustomerTab.jsx` remains 100% untouched.
> **Excluded by User Request**: Voice Speech Synthesis / Camp Literacy Audio & Haptic Vibrations / Web Audio chimes are completely excluded.

---

## 1. Overview & Selected Capabilities

Based on your review, we are adding the highest-value fintech security, live register updates, and legal statement export features to the PWA while keeping the app silent and distraction-free:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        CORE ENHANCEMENT SUITE                          │
├────────────────────────────────┬───────────────────────────────────────┤
│ 1. Biometric Security Gate     │ WebAuthn 1-touch fingerprint/FaceID   │
│                                │ with 4-digit PIN fallback             │
├────────────────────────────────┼───────────────────────────────────────┤
│ 2. Instant Khata Freeze        │ "Card Lost" toggle on flipped back to │
│                                │ block credit POS checkouts            │
├────────────────────────────────┼───────────────────────────────────────┤
│ 3. Live Register Alert Toast   │ Real-time floating purchase notice    │
│                                │ when cashier scans items at checkout  │
├────────────────────────────────┼───────────────────────────────────────┤
│ 4. Statement Export & Legal    │ Print/PDF thermal receipt download &  │
│                                │ NBR 10% VAT / CR official credentials │
├────────────────────────────────┼───────────────────────────────────────┤
│ 5. WhatsApp Ledger Share       │ 1-tap pre-formatted WhatsApp summary  │
└────────────────────────────────┴───────────────────────────────────────┘
```

---

## 2. Feature Breakdown & Implementation Tasks

### Task 1: Biometric App Lock & PIN Privacy Gate
* **Goal**: Protect sensitive balances and purchase itemization in shared camp accommodation.
* **UX Design**:
  - In the apex bar, next to the privacy eye icon, add a biometric fingerprint/lock button.
  - When active, balance numbers on cards and ledger rows display a frosted privacy shield (`••••••`) until unlocked.
  - Tapping to unlock triggers the browser's native `navigator.credentials.get()` (WebAuthn biometric sensor) with a prompt fallback for a 4-digit Khata PIN (`1234`).
* **Implementation Details**:
  - State: `isBiometricLocked` (boolean), `showPinModal` (boolean), `enteredPin` (string).
  - WebAuthn integration with graceful fallback if the device has no biometric hardware.

---

### Task 2: Instant Khata Freeze Toggle ("Card Lost / Stolen")
* **Goal**: Allow patrons to immediately freeze in-store credit purchases if their phone, barcode, or counter pass is misplaced.
* **UX Design**:
  - Positioned on the back of the 3D flipped card (under the barcode and PIN block).
  - A clean, enterprise-styled toggle:
    - Normal State: `Active • Ready for POS Scanning` (Emerald indicator).
    - Frozen State: `Locked • Khata Purchases Blocked` (Crimson indicator).
  - When frozen, the front of the card displays a subtle crimson security banner: `CARD FROZEN • IN-STORE CREDIT PAUSED`, and POS QR pass access is temporarily locked.
* **Implementation Details**:
  - Card-scoped state: `isCardFrozen` (boolean per card).
  - Confirmation modal before freezing to prevent accidental lockouts.

---

### Task 3: Real-Time Cashier Register Push Toast
* **Goal**: Instant patron peace of mind when a cashier rings up items at the checkout counter.
* **UX Design**:
  - A floating, non-intrusive dark glass pill sliding in from the top:
    `🛒 Purchase Notice • #INV-84920 (BD 2.950) — Just now`.
  - Displays item count and thumbnail without interrupting navigation.
  - Automatically auto-dismisses after 5 seconds or on swipe/dismiss `✕`.
* **Implementation Details**:
  - State: `liveRegisterAlert` (`null | { invoiceNo, amount, items, time }`).
  - Simulator trigger for preview testing + deep-link support (`?test_alert=true`).

---

### Task 4: Statement Export & Bahrain NBR 10% VAT Compliance
* **Goal**: Provide downloadable statements for employer food allowances and display official Ministry of Industry & Commerce credentials.
* **UX Design**:
  - Inside the dedicated **"All Transactions"** page:
    - Top action button: `📄 Export Statement (PDF / Print)`.
    - Generates a clean, print-optimized Bahrain Tax Invoice statement with VAT breakdown, Patron CPR, date range, and merchant stamp.
  - In the menu drawer / modal:
    - Official Bahrain credentials card:
      - Commercial Registration: `CR: 12345-1`
      - NBR Tax ID: `VAT: 200000000000002`
      - Location: `Block 951, Askar Industrial Area, Kingdom of Bahrain`
      - Legal Notice: `Authorized Credit Ledger under CBB & NBR Standard V1.4`

---

### Task 5: 1-Tap WhatsApp Ledger Share
* **Goal**: Seamlessly share personal balances or roommate split debts with one tap.
* **UX Design**:
  - A dedicated action in the bottom dock and inside the Roommate Split modal:
    `Share Ledger via WhatsApp`.
  - Automatically formats the WhatsApp message:
    ```
    *Layali Supermarket — Khata Statement*
    Customer: Mohammed Al-Doseri (CUST-8492)
    Personal Balance: BD 45.200
    Mess #12 Share: BD 8.420
    Total Outstanding: BD 53.620
    Settle online via BenefitPay Fawri+:
    https://askar-khata-pwa.vercel.app/preview
    ```

---

## 3. Verification & Testing Plan

1. **Local Build & Typecheck**:
   - Run `npm run build` in `askar-khata-pwa` to guarantee 0 build warnings or syntax errors.
2. **Visual Screenshot Verification**:
   - Capture headless screenshots for:
     - `locked_privacy_screen.png`: Biometric locked state with frosted balances.
     - `frozen_card_state.png`: Flipped card showing active freeze toggle and warning.
     - `live_cashier_toast.png`: Top floating real-time purchase notification.
     - `tax_statement_print_view.png`: Printable PDF tax statement modal.
3. **Production Deployment**:
   - Deploy to Vercel production and provide clickable live URLs.

---

## 4. Approval Request

Please review this plan. Upon your approval, I will proceed with implementing these exact capabilities in `CustomerTabPreview.jsx`.
