# Google Pay Transaction History Redesign Master Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Redesign the transaction history section in `CustomerTabPreview.jsx` to match Google Pay's signature transaction experience: display only the last 10 transactions on the main card view with a prominent "See all" button that transitions to a dedicated full-screen transaction page with invoice search, filter boxes, monthly grouping, and itemized invoice inspection.

**Architecture:**
- **Main Card View**: Replaces the bulky date-picker and filter chips on the main view with a streamlined Google Pay "Recent activity" list capped at 10 items, featuring circular avatars, merchant/invoice labels, time stamps, and amount color-coding. At the bottom sits an authentic Google Pay pill action: **`See all transactions ›`**.
- **Dedicated All-Transactions Sub-View**: A full-featured sub-page view (`activeSubView === 'ALL_TRANSACTIONS'`) featuring a Google Pay top app bar with back navigation, an instant optical search bar (matching invoice IDs, item names, or amounts), horizontal Google Pay filter boxes (`All`, `Bills`, `Payments`, `Card Scope`), and month-based transaction section headers (`November 2026`, etc.).
- **Itemized Invoice Modal & URL Routing**: Tapping any transaction in either view opens the digital tax receipt breakdown. Query parameter `?view=all_tx` allows direct deep-linking and automated headless testing.

**Tech Stack:**
- React 18+ (Hooks, `useMemo`, `useCallback`, `useState`)
- Tailwind CSS (Google Pay typography, circular squircle avatars, custom scrollbars)
- Lucide React Icons (`Search`, `ArrowLeft`, `ShoppingBag`, `CreditCard`, `Calendar`, `ChevronRight`, `SlidersHorizontal`, `Filter`, `X`)
- Headless Chrome QA for automated screenshot verification

**Safety Boundary:**
- `askar-khata-pwa/src/pages/CustomerTab.jsx` MUST REMAIN 100% UNTOUCHED until explicit user instruction.
- All modifications strictly confined to `CustomerTabPreview.jsx`.

---

## Proposed User Experience & Design Breakdown

### 1. Main Screen: Google Pay 10-Item "Recent Activity"
```
┌─────────────────────────────────────────────────────────────┐
│ [Card Hero (Personal Credit Card / Mess Cards)]            │
├─────────────────────────────────────────────────────────────┤
│ Recent Activity                                             │
│                                                             │
│  (🛍️)  #INV-84920                                 -BD 2.950 │
│        23 Nov, 8:45 PM • 3 items • Layali Store   Khata Dr  │
│                                                             │
│  (💳)  BenefitPay Fawri+                         +BD 20.000 │
│        20 Nov, 5:15 PM • Ref: PAY-40192           Completed │
│                                                             │
│  ... (up to 10 most recent transactions) ...                │
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │          See all 24 transactions  ›                   │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### 2. Next Screen: Google Pay Full Transaction History (`view=all_tx`)
```
┌─────────────────────────────────────────────────────────────┐
│ ←  Transactions                                             │
├─────────────────────────────────────────────────────────────┤
│ 🔍 [ Search by invoice #, item (e.g. Milk), amount... ]  ✕  │
├─────────────────────────────────────────────────────────────┤
│ [All]  [Bills / Purchases]  [Payments (Fawri+)]  [This Month]│
├─────────────────────────────────────────────────────────────┤
│ NOVEMBER 2026                                               │
│  (🛍️)  #INV-84920 • 3 items                        -BD 2.950 │
│        23 Nov, 8:45 PM • Almarai Milk, Khubz, Eggs          │
│                                                             │
│  (💳)  BenefitPay Fawri+                         +BD 20.000 │
│        20 Nov, 5:15 PM • Settlement Received                │
│                                                             │
│ OCTOBER 2026                                                │
│  (🛍️)  #INV-78401 • 5 items                        -BD 6.400 │
│        30 Oct, 7:10 PM • Sadia Chicken, Rice, Oil           │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

---

## Detailed Task Breakdown

### Task 1: Enrich Mock Dataset with Comprehensive Transaction History
- **File:** `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`
- **Goal:** Expand mock transactions to 20+ realistic Bahrain retail grocery purchases and Fawri+ settlements across October and November 2026 so that:
  - Exactly 10 items show on the main card view.
  - The remaining 10+ items show on the "See all" page.
  - Real items (e.g. Almarai Milk, Khubz, Sadia Chicken, Sunflower Oil, Red Label Tea, Fresh Eggs) are present for search queries.

### Task 2: Implement Main Card View Google Pay 10-Item List & "See All" Action
- **File:** `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`
- **Goal:** Redesign the section directly below the card:
  - Header: Clean Google Pay style typography `Recent activity` (Arabic: `النشاط الأخير`).
  - Cap list at `slice(0, 10)` items.
  - Redesign transaction row with Google Pay circular avatar, clear invoice number, localized timestamp, and crisp amount badge.
  - Add Google Pay style full-width capsule button: **`See all (X) transactions ›`** (`عرض جميع المعاملات`).
  - Clicking "See all" sets `activeSubView = 'ALL_TRANSACTIONS'` and scrolls smoothly to top.

### Task 3: Build Google Pay "All Transactions" Full-Screen Sub-View
- **File:** `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`
- **Goal:** Implement the full-screen transaction page:
  - **Top App Bar**: Back arrow `← Back to Wallet` (returns to main card view), Title `Transactions`, clear spacing.
  - **Google Pay Search Bar**:
    - Floating pill search input with magnifying glass icon.
    - Matches invoice numbers (`INV-84920`), item descriptions (`Milk`, `Eggs`, `Tomatoes`), dates, or amounts.
    - Live clear button (`✕`) when text is typed.
  - **Google Pay Filter Boxes / Chips**:
    - Horizontal scroll container with active chip highlighting:
      - `All Transactions`
      - `Bills & Purchases`
      - `Fawri+ Payments`
      - `Active Card Only` vs `All Cards Combined`
      - `This Month (Nov)` vs `Past Months`
  - **Monthly Date Grouping**:
    - Group transactions under sticky/subtle month headers: `NOVEMBER 2026`, `OCTOBER 2026`, etc.
  - **Empty State**:
    - Google Pay style clean empty search graphic with a "Reset Filters" action when queries match 0 items.

### Task 4: Connect Invoice Inspection Modal & URL Query Support
- **File:** `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`
- **Goal:**
  - Tapping any transaction in either view opens the digital itemized tax receipt modal.
  - Add query param support `?view=all_tx` so the "See all" view can be directly opened, tested, and shared.
  - Ensure back button cleanly returns to the main card deck without page reload.

### Task 5: Build, Automated QA Screenshots & Production Deployment
- **Files:** `scratch/take_screenshot.js`, Vercel production deployment
- **Goal:**
  - Compile Vite build with zero errors.
  - Deploy to Vercel production alias `https://askar-khata-pwa.vercel.app`.
  - Capture high-resolution screenshots of:
    1. Main Card View with 10 recent transactions and "See all" button.
    2. "All Transactions" Google Pay page with search bar, filter boxes, and monthly grouping.
    3. Filtered/Search state showing instant search results.
  - Confirm `CustomerTab.jsx` remains 100% untouched.
