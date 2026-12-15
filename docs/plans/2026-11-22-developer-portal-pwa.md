# Developer Portal for Customer Accounts in PWA Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Build a secure, completely stealth developer portal inside the PWA (`/dev`) accessible exclusively by the developer to inspect, search, and manage all customer Khata accounts, view live balances and itemized statements, and toggle account locks with full bypass of customer phone-lock restrictions.

**Architecture:** A hidden frontend route (`/dev`) guarded by a Master Developer Passkey and signed 24h Developer JWT, communicating with dedicated rate-limited backend endpoints (`/api/dev/auth`, `/api/dev/customers`, `/api/dev/customer/:id/freeze`). When inspecting accounts (`/tab/:id?dev_mode=1`), an active developer session bypasses single-customer device binding and phone locks, rendering a sticky "Developer Inspection Bar" with 1-click return to the developer console.

**Tech Stack:** React 19, React Router v7, Fastify, LibSQL (Turso Mumbai), JSON Web Tokens (JWT), Lucide Icons, Vite, Vercel Edge.

---

### Task 1: Backend Developer Authentication & Accounts API

**Files:**
- Modify: `askar-khata-pwa/api/server.js`
- Test: `askar-khata-pwa/scripts/test_dev_api.mjs`

**Step 1: Write the failing test for developer auth & customer listing**
Create `askar-khata-pwa/scripts/test_dev_api.mjs` that attempts:
1. `POST /api/dev/auth` with invalid key (expects 401 Unauthorized).
2. `POST /api/dev/auth` with valid master developer key (expects 200 OK + JWT).
3. `GET /api/dev/customers` with developer JWT (expects 200 OK + customer list & KPI stats).
4. `GET /api/dev/customers` without JWT (expects 401 Unauthorized).
5. Verify rate limiting locks out after 5 consecutive bad attempts.

**Step 2: Run test to verify it fails**
Run: `node askar-khata-pwa/scripts/test_dev_api.mjs`
Expected: FAIL (endpoints not defined).

**Step 3: Implement developer endpoints in `server.js`**
- Define `DEV_MASTER_KEY = process.env.DEV_SECRET || process.env.INTERNAL_SYNC_SECRET || 'layali_dev_super_master_2026'`.
- Implement `POST /api/dev/auth`:
  - Check IP rate limit (max 5 strikes, 30m lockout).
  - Verify `developerKey === DEV_MASTER_KEY` (using `crypto.timingSafeEqual`).
  - Sign JWT: `{ role: 'DEVELOPER', devId: 'lead_developer', exp: '24h' }`.
- Implement `GET /api/dev/customers`:
  - Verify developer JWT from `Authorization: Bearer <token>`.
  - Fetch all customers with running balance, mess details, credit limits, card UID, CPR, and active status.
  - Calculate aggregate store KPIs (total debt, total credit, active count, frozen count).
- Implement `POST /api/dev/customer/:id/freeze`:
  - Allows toggling account freeze state.
- Update `handleKhataStatementOrTab`:
  - Allow developer JWT (`role: 'DEVELOPER'`) to view any customer tab or statement, bypassing device token checks.

**Step 4: Run test to verify it passes**
Run: `node askar-khata-pwa/scripts/test_dev_api.mjs`
Expected: PASS.

---

### Task 2: Build Developer Portal Frontend Component (`DevPortal.jsx`)

**Files:**
- Create: `askar-khata-pwa/src/pages/DevPortal.jsx`
- Test: `askar-khata-pwa/scripts/test_dev_portal_component.mjs`

**Step 1: Create `DevPortal.jsx`**
- **Stealth Gateway View (Locked State)**:
  - Dark terminal styling with violet/emerald ambient theme.
  - Obscure login form: "System Developer Gateway • Restricted".
  - Master Developer Passkey input with reveal toggle.
  - Rate limit warning and failure countdown.
  - Authenticates via `/api/dev/auth` and stores token in `sessionStorage.setItem('khata_dev_jwt', token)`.
- **Developer Console View (Unlocked State)**:
  - **Top Bar**: Developer badge, session active indicator, "🔒 Lock & Exit Console" button.
  - **Live KPI Grid**:
    - Total Customers count.
    - Total Store Debt Owed (BHD).
    - Total Advance Store Credit (BHD).
    - Active vs. Frozen Accounts.
  - **Search & Filters**:
    - Search input: matches Name, Phone, CPR, Account ID, NFC Card UID.
    - Filter chips: All, Debt (> 0), Credit (< 0), Frozen, Mess Groups.
    - Sort selector: Highest Debt, Alphabetical, Most Recent.
  - **Customer Roster Table & Cards**:
    - Customer name, phone, CPR, balance with colored badge.
    - Quick actions:
      - 👁️ **"Inspect Tab"**: Navigates to `/tab/:id?dev_mode=1`.
      - 📄 **"View Statement"**: Navigates to `/statement/:id?dev_mode=1`.
      - ❄️ / 🔓 **"Toggle Freeze"**: Calls `/api/dev/customer/:id/freeze`.
      - 📋 **"Copy Deep Link"**: Copies URL for receipt testing.

**Step 2: Write test to verify component syntax and structure**
Run: `node askar-khata-pwa/scripts/test_dev_portal_component.mjs`
Expected: PASS.

---

### Task 3: Integrate Developer Inspection Bypass in `CustomerTab.jsx`

**Files:**
- Modify: `askar-khata-pwa/src/pages/CustomerTab.jsx`
- Test: `askar-khata-pwa/scripts/test_dev_tab_inspection.mjs`

**Step 1: Write test for Developer Inspection Bypass**
Create `askar-khata-pwa/scripts/test_dev_tab_inspection.mjs` verifying:
1. When `isDevSession` is active, `isDeviceBoundToOther` IDOR check is bypassed.
2. Customer's personal phone lock is bypassed.
3. Top developer inspection bar renders with a working back link to `/dev`.
4. Developer JWT is included in the outgoing `fetchLedger` request headers.

**Step 2: Update `CustomerTab.jsx`**
- Detect developer session:
  ```javascript
  const isDevSession = typeof window !== 'undefined' && Boolean(
    sessionStorage.getItem('khata_dev_jwt') || searchParams.get('dev_mode') === '1'
  );
  ```
- Bypass IDOR check when `isDevSession` is true:
  ```javascript
  const isDeviceBoundToOther = !isDevSession && Boolean(boundCustomerId && customerId && boundCustomerId !== customerId);
  ```
- Bypass phone lock when `isDevSession` is true:
  ```javascript
  const [phoneLockRequired, setPhoneLockRequired] = useState(() => {
    if (isDevSession) return false;
    // ...
  });
  ```
- Send developer JWT in headers:
  ```javascript
  const devJwt = sessionStorage.getItem('khata_dev_jwt');
  if (devJwt) headers['Authorization'] = `Bearer ${devJwt}`;
  ```
- Render sticky top developer inspection bar:
  `🛠️ Developer Inspection Mode | [Customer Name] | [← Return to Dev Portal]`

**Step 3: Run test to verify it passes**
Run: `node askar-khata-pwa/scripts/test_dev_tab_inspection.mjs`
Expected: PASS.

---

### Task 4: App Routing & Stealth Registration in `App.jsx`

**Files:**
- Modify: `askar-khata-pwa/src/App.jsx`
- Test: `askar-khata-pwa/scripts/test_stealth_routing.mjs`

**Step 1: Update `App.jsx`**
- Lazy-load `DevPortal`:
  ```javascript
  const DevPortal = lazy(() => import('./pages/DevPortal'));
  ```
- Add routes:
  ```jsx
  <Route path="/dev" element={<DevPortal />} />
  <Route path="/developer" element={<DevPortal />} />
  ```
- Ensure no links or icons to `/dev` or `/developer` exist in `HamburgerDrawer.jsx` or `HomeLookup.jsx`.

**Step 2: Write stealth routing test**
Run: `node askar-khata-pwa/scripts/test_stealth_routing.mjs`
Verify that `/dev` route exists in `App.jsx`, but 0 references exist in public UI components.
Expected: PASS.

---

### Task 5: End-to-End Verification & Production Deployment

**Files:**
- Run: Full verification suite (`askar-khata-pwa/scripts/verify_full_dev_portal.mjs`)
- Build: `cd askar-khata-pwa && npm run build`
- Deploy: `cd askar-khata-pwa && npx vercel --prod --yes`

**Step 1: Execute full test suite**
Run: `node askar-khata-pwa/scripts/verify_full_dev_portal.mjs`
Expected: All tests pass with code 0.

**Step 2: Compile Vite production bundle**
Run: `cmd /c "cd askar-khata-pwa && npm run build"`
Expected: Build succeeds in <2s with 0 errors.

**Step 3: Deploy to Vercel production**
Run: `cmd /c "cd askar-khata-pwa && npx vercel --prod --yes"`
Expected: Production deployment succeeds.

**Step 4: Live production smoke test**
- Verify `POST https://askar-khata-pwa.vercel.app/api/dev/auth` with developer passkey returns valid JWT.
- Verify `GET https://askar-khata-pwa.vercel.app/api/dev/customers` with JWT returns all store accounts.
- Verify unauthenticated requests return 401.
- Verify developer inspection of live customer tabs works without IDOR blockage.
