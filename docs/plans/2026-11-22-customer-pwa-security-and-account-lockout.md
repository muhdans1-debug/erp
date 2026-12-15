# Customer PWA Security: Native Phone Lock (Biometrics/Screen Lock) & Inter-Account Lockout Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Provide zero-friction, elderly- and laborer-friendly security authentication for the Customer PWA using the smartphone's native phone lock (Fingerprint, Face ID, Device Pattern) via WebAuthn instead of requiring a memorized 4-digit PIN, while permanently locking devices to their legitimate owner and eliminating all UI options to navigate or switch to another customer's account.

**Architecture:**
1. **Native Phone Lock & Biometrics (WebAuthn / Passkeys)**:
   - Utilizes `window.PublicKeyCredential` and `navigator.credentials` supported on Android Chrome and iOS Safari.
   - When a patron opens their Khata, the OS natively prompts their familiar phone lock (*Fingerprint, Face ID, or Screen Lock Pattern*).
   - Zero numbers to memorize, zero typing, completely friendly for non-literate and elderly laborers.
2. **Proof-of-Possession Physical Receipt QR Pairing**:
   - The primary onboarding vector is the physical thermal paper receipt handed to the customer by the cashier.
   - Scanning the receipt QR code cryptographically pairs their phone to their customer profile and registers their device authenticator.
3. **Hermetic Single-Account Device Affinity (Anti-IDOR)**:
   - Once a device is bound to Customer A (`my_khata_customer_id = 'cust_A'`), any attempt to access another customer's URL (`/tab/cust_B`) triggers an immediate IDOR Lockout Gate, completely blocking access and routing them back to Customer A.
4. **Zero Account-Switching UI**:
   - Completely remove the "Switch Account" link, "Back to Search" link, "Khata Search & QR Scanner" drawer option, and public customer directory searching.

**Tech Stack:** Web Authentication API (WebAuthn / FIDO2), React 19, React Router v7, LocalStorage, Vercel Serverless / Cloudflare Edge Workers, LibSQL/Turso.

---

### Task 1: Create Native Phone Lock (Biometrics & Screen Lock) Authentication Utility

**Files:**
- Create: `askar-khata-pwa/src/utils/phoneLockAuth.js`
- Test: `askar-khata-pwa/scripts/test_phone_lock_auth.mjs`

**Step 1: Write test for phone lock utility**
Create `askar-khata-pwa/scripts/test_phone_lock_auth.mjs` to test:
- Detecting if the device supports native phone lock (`isPhoneLockAvailable()`).
- Creating and storing a local device credential.
- Authenticating the user with native device biometrics (`verifyPhoneLock()`).
- Fallback token verification for older budget devices without biometrics.

**Step 2: Run test to verify it fails**
Run: `node askar-khata-pwa/scripts/test_phone_lock_auth.mjs`
Expected: FAIL (module not created yet).

**Step 3: Implement `phoneLockAuth.js`**
Write `askar-khata-pwa/src/utils/phoneLockAuth.js` with:
- `isPhoneLockAvailable()`: checks `window.PublicKeyCredential && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()`.
- `registerPhoneLock(customerId, customerName)`: triggers native OS prompt (*"Register Fingerprint / Screen Lock for Layali Khata"*), storing public credential ID.
- `verifyPhoneLock(customerId)`: triggers native OS prompt (*"Touch Fingerprint sensor or verify Phone Lock"*). Returns `true` on success.
- `isDeviceAuthorized(customerId)`: verifies local device binding token.

**Step 4: Run test to verify it passes**
Run: `node askar-khata-pwa/scripts/test_phone_lock_auth.mjs`
Expected: PASS.

**Step 5: Commit**
```bash
git add askar-khata-pwa/src/utils/phoneLockAuth.js askar-khata-pwa/scripts/test_phone_lock_auth.mjs
git commit -m "feat(pwa): add native phone lock and biometric WebAuthn security utility"
```

---

### Task 2: Strip All Account-Switching and Search Links from UI

**Files:**
- Modify: `askar-khata-pwa/src/components/HamburgerDrawer.jsx:310-330`
- Modify: `askar-khata-pwa/src/pages/CustomerTab.jsx:2305-2315`
- Modify: `askar-khata-pwa/src/App.jsx:55-85`
- Test: `askar-khata-pwa/scripts/test_ui_stripping.mjs`

**Step 1: Write test to verify removed links**
Assert that:
- `HamburgerDrawer.jsx` has NO links to `/` or `homeLookup`.
- `CustomerTab.jsx` has NO links containing `?switch=1` or `switchAcc`.
- `App.jsx` ignores `?switch=1` or `?reset=1` if a customer ID is already bound.

**Step 2: Run test to verify failure**
Run: `node askar-khata-pwa/scripts/test_ui_stripping.mjs`
Expected: FAIL.

**Step 3: Remove links**
- In `HamburgerDrawer.jsx`: Remove the `Khata Search & QR Scanner` (`<Link to="/">`) row.
- In `CustomerTab.jsx`: Remove the `Switch Account / Setup New Phone` link block.
- In `App.jsx`: Remove `?switch=1` and `?reset=1` query param bypass from `RootDispatcher`. Once bound, it always opens `/tab/:customerId`.

**Step 4: Run test to verify it passes**
Run: `node askar-khata-pwa/scripts/test_ui_stripping.mjs`
Expected: PASS.

**Step 5: Commit**
```bash
git add askar-khata-pwa/src/components/HamburgerDrawer.jsx askar-khata-pwa/src/pages/CustomerTab.jsx askar-khata-pwa/src/App.jsx askar-khata-pwa/scripts/test_ui_stripping.mjs
git commit -m "security(pwa): eliminate all account switching and directory search navigation options"
```

---

### Task 3: Implement Native Phone Lock Gate & IDOR Lockout in `CustomerTab.jsx`

**Files:**
- Modify: `askar-khata-pwa/src/pages/CustomerTab.jsx:480-530, 1170-1230`
- Test: `askar-khata-pwa/scripts/test_customer_tab_security.mjs`

**Step 1: Write test for phone lock gate and IDOR lockout**
Create `askar-khata-pwa/scripts/test_customer_tab_security.mjs` to test:
- Attempting to load `/tab/cust-B` on a phone bound to `cust-A` renders `AccountMismatchLockoutScreen` with zero data leakage.
- Accessing the bound account prompts for 1-touch Native Phone Lock (Fingerprint/Face/Screen Lock).
- Verifying the phone lock grants instant access.

**Step 2: Run test to verify failure**
Run: `node askar-khata-pwa/scripts/test_customer_tab_security.mjs`
Expected: FAIL.

**Step 3: Implement in `CustomerTab.jsx`**
- **Strict Device Affinity Check**:
  ```javascript
  const boundCustomerId = typeof window !== 'undefined' ? localStorage.getItem('my_khata_customer_id') : null;
  const isDeviceBoundToOther = Boolean(boundCustomerId && customerId && boundCustomerId !== customerId);
  ```
- If `isDeviceBoundToOther` is true:
  - Render `AccountMismatchLockoutScreen` with a single button: *"Return to My Khata"*.
- **Native Phone Lock Gate**:
  - If device lock is enabled on this phone:
    - Display 1-touch prompt: *"Touch Fingerprint or Unlock Phone to Open Layali Khata"*.
    - Non-literate friendly: big green Fingerprint / Shield icon with multilingual text (English, Arabic, Malayalam, Bengali, Hindi).
    - Tapping the icon calls `verifyPhoneLock(customerId)`.
    - Once unlocked, session is remembered for 90 days on this device.

**Step 4: Run test to verify it passes**
Run: `node askar-khata-pwa/scripts/test_customer_tab_security.mjs`
Expected: PASS.

**Step 5: Commit**
```bash
git add askar-khata-pwa/src/pages/CustomerTab.jsx askar-khata-pwa/scripts/test_customer_tab_security.mjs
git commit -m "security(pwa): integrate native phone lock biometrics and IDOR device lockout"
```

---

### Task 4: Lockdown `HomeLookup.jsx` to Private Receipt QR Pairing Only

**Files:**
- Modify: `askar-khata-pwa/src/pages/HomeLookup.jsx:305-340, 720-920`
- Test: `askar-khata-pwa/scripts/test_homelookup_lockdown.mjs`

**Step 1: Write test for HomeLookup lockdown**
Verify that:
- `recentAccounts` list is completely removed (no names or previous accounts exposed).
- `managerSearch` customer directory is completely removed from customer view.
- Screen provides ONLY the receipt QR camera scanner to pair a phone.

**Step 2: Run test to verify failure**
Run: `node askar-khata-pwa/scripts/test_homelookup_lockdown.mjs`
Expected: FAIL.

**Step 3: Refactor HomeLookup to Receipt-Only Pairing Screen**
- Remove `recentAccounts` state and rendering list.
- Remove `managerSearch` customer directory search.
- Clean, focused interface for laborers and elderly patrons:
  - Big visual camera button: *"Scan Your Store Receipt QR Code to Open Your Account"*.
  - When the receipt QR is scanned, the phone automatically binds to that customer and prompts to enable Fingerprint / Phone Lock for future visits.

**Step 4: Run test to verify it passes**
Run: `node askar-khata-pwa/scripts/test_homelookup_lockdown.mjs`
Expected: PASS.

**Step 5: Commit**
```bash
git add askar-khata-pwa/src/pages/HomeLookup.jsx askar-khata-pwa/scripts/test_homelookup_lockdown.mjs
git commit -m "security(pwa): restrict home landing page to physical receipt QR pairing"
```

---

### Task 5: Backend API Shielding with Device Authorization Tokens

**Files:**
- Modify: `askar-khata-pwa/api/server.js:1480-1550`
- Modify: `askar-edge-api/src/routes/khata.ts:1100-1135`
- Test: `askar-khata-pwa/scripts/test_api_auth_defense.mjs`

**Step 1: Write test for API device token verification**
Create `askar-khata-pwa/scripts/test_api_auth_defense.mjs`:
- Unauthenticated requests to `/api/khata/:id/tab` without a valid device token or POS signature return `401 Unauthorized` without leaking balance or transaction history.
- Requests carrying the registered device token (`x-khata-device-token`) or POS authorization return the full ledger.

**Step 2: Run test to verify failure**
Run: `node askar-khata-pwa/scripts/test_api_auth_defense.mjs`
Expected: FAIL.

**Step 3: Implement device token verification in backend**
- In `api/server.js` and `askar-edge-api/src/routes/khata.ts`:
  - Verify `x-khata-device-token` or valid JWT.
  - If valid token matches the requested customer ID, deliver the ledger.
  - If token is missing, invalid, or belongs to another customer, deny access (`401 Unauthorized`).

**Step 4: Run test to verify it passes**
Run: `node askar-khata-pwa/scripts/test_api_auth_defense.mjs`
Expected: PASS.

**Step 5: Commit**
```bash
git add askar-khata-pwa/api/server.js askar-edge-api/src/routes/khata.ts askar-khata-pwa/scripts/test_api_auth_defense.mjs
git commit -m "security(api): enforce device token authorization on Khata tab endpoints"
```

---

### Task 6: Full Verification, Production Build & Vercel Deployment

**Files:**
- Build: `askar-khata-pwa`
- Deploy: Vercel Production (`npx vercel --prod --yes`)
- Test: `askar-khata-pwa/scripts/verify_full_pwa_security.mjs`

**Step 1: Run comprehensive security verification suite**
Run: `node askar-khata-pwa/scripts/verify_full_pwa_security.mjs`
Expected: PASS across all security and accessibility checks.

**Step 2: Production Build and Deploy**
```bash
cd askar-khata-pwa
npm run build
npx vercel --prod --yes
```

**Step 3: Live Verification**
Test live URL `https://askar-khata-pwa.vercel.app` to verify:
- Zero account switching links in UI.
- Native phone lock / fingerprint verification prompts cleanly.
- IDOR attempts to view other accounts are blocked.
