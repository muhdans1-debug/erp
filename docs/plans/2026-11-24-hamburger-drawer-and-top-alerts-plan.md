# Hamburger Drawer & Top Alert Architecture Implementation Plan (Updated)

> **Design Constraint Enforced**: As instructed by the user:
> 1. **ZERO** UI clutter is added to the main wallet card screen.
> 2. The **ONLY** exception permitted on the main screen is the **floating top alert notification** when a transaction or notice occurs.
> 3. Inside the Hamburger Drawer: **`Patron Account Status & Multi-Card Selector` is completely REMOVED**.
>
> **Scope Boundary**: All modifications remain strictly confined to `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`. `CustomerTab.jsx` remains 100% untouched.

---

## 1. Architectural Blueprint

```
                      MAIN FULL-SCREEN VIEW (PRISTINE & UNCLUTTERED)
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │  [☰ MENU]   LAYALI AL-KHARIF                          [👁] [QR] [↻]          │
 │  ──────────────────────────────────────────────────────────────────────────  │
 │                                                                              │
 │    ┌────────────────────────────────────────────────────────────────────┐    │
 │    │  🛒 Live Register Notice: #INV-84920 (BD 2.950) — Just now     [✕] │    │  <-- EXCEPTION:
 │    └────────────────────────────────────────────────────────────────────┘    │      Floating Top Alert Only
 │                                                                              │
 │         [ 3D Obsidian Titanium Physical Credit Card Deck ]                   │
 │                                                                              │
 │         Recent activity (Latest 10 transactions)                             │
 │         [See all 16 transactions ›]                                          │
 │                                                                              │
 │  [ 💳 Settle Personal Credit Card • Fawri+ ]                                 │
 └──────────────────────────────────────────────────────────────────────────────┘
                                  │
                                  ▼ (Tapping ☰ MENU opens slide-out drawer)
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │                      HAMBURGER DRAWER (CLEAN FINTECH)                        │
 ├──────────────────────────────────────────────────────────────────────────────┤
 │  • Store Header & Official CR / NBR VAT Credentials                          │
 │  • Instant Khata Card Freeze Toggle ("Lost Card")                            │
 │  • Biometric 1-Touch App Lock & PIN Security                                 │
 │  • Export / Print Bahrain Tax Statement (PDF)                                │
 │  • Share Ledger Breakdown via WhatsApp                                       │
 │  • Language Selector (EN / AR / ML)                                          │
 │  • Store Support Hotline & Direct WhatsApp Chat                              │
 └──────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Core Components to Implement

### Component A: Floating Top Alert Notification (The Only Main-Screen Element)
* **Trigger Condition**: When an in-store cashier scan occurs, or deep-linked with `?alert=mock_scan`.
* **Visual Presentation**:
  - Pinned fixed at `top-4 left-4 right-4 z-[9999] max-w-md mx-auto`.
  - Dark glass surface (`bg-[#161616]/95 border border-emerald-500/40 text-white backdrop-blur-xl shadow-2xl rounded-2xl p-3.5`).
  - Contains:
    - Glowing emerald shopping cart icon (`🛒`).
    - Title: `Purchase Notice • Layali POS Register`.
    - Content: `#INV-84920 • BD 2.950 (3 items) — Just now`.
    - Dismiss button (`✕`).
  - Auto-dismisses smoothly after 6 seconds using CSS slide-out animation.
  - Zero layout shift: Positioned with `fixed`, so it never moves or displaces the 3D card deck or scroll container.

---

### Component B: Hamburger Menu Button in Apex Header
* **Location**: Top-left apex bar before `LAYALI AL-KHARIF`.
* **Visual**:
  - Clean `☰ MENU` button (`h-8 px-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center gap-1.5 text-xs font-bold text-white transition active:scale-95`).
  - Tapping opens the slide-out drawer (`setIsDrawerOpen(true)`).

---

### Component C: Slide-out Hamburger Drawer (`isDrawerOpen === true`)
*(Patron Account Status & Multi-Card Selector have been completely excluded)*
* **Layout & Structure**:
  - Smooth backdrop blur (`bg-black/80 backdrop-blur-md`).
  - Slide-in drawer panel from left (or right in Arabic RTL):
    1. **Store Header & Official Credentials**:
       - `LAYALI SUPERMARKET • Central Branch, Kingdom of Bahrain`
       - Official Badges: `CR: 12345-1` • `NBR 10% VAT: 200000000000002` • `Block 951, Askar`.
    2. **Card Security Suite**:
       - **Instant Card Freeze Toggle**: One-tap toggle to freeze/unfreeze in-store credit purchases if a card is misplaced.
       - **Biometric App Lock**: Toggle 1-touch fingerprint / Face ID lock with 4-digit PIN fallback.
    3. **Reports & Statements**:
       - **Export Statement (PDF / Print)**: Opens a printable Bahrain tax invoice statement modal.
       - **Share via WhatsApp**: Pre-formats full ledger balance and BenefitPay link for WhatsApp sharing.
    4. **Language & Store Help**:
       - Multilingual switcher (`EN` / `AR` / `ML`).
       - Direct store hotline call (`+973 39000000`) & WhatsApp customer service.

---

## 3. Implementation Steps

1. **Step 1: Top Floating Notification System**:
   - Add state `liveTxAlert` in `CustomerTabPreview.jsx`.
   - Render the non-disruptive fixed floating alert toast with auto-timer and dismiss handler.
   - Support `?alert=mock` for live testing.

2. **Step 2: Hamburger Button in Header**:
   - Integrate `☰ MENU` button on the left of `LAYALI AL-KHARIF`.

3. **Step 3: Hamburger Drawer Panel**:
   - Embed the dark fintech drawer with Card Freeze toggle, Biometric lock, Statement PDF export, WhatsApp share, official credentials, and language switcher.
   - Strictly omit any Patron status or card switching.

4. **Step 4: Printable Statement Modal**:
   - Render clean thermal/A4 Bahrain Tax Statement when triggered from the drawer.

5. **Step 5: Build, Deploy & Screenshot Verification**:
   - Run `npm run build`, deploy to Vercel production, and capture visual proof for:
     - `main_screen_with_top_alert.png` (Showing pristine main card view + floating top alert).
     - `hamburger_drawer_clean.png` (Showing the streamlined drawer).

---

## 4. User Approval

Please approve this updated plan to begin implementation.
