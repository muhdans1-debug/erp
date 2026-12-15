# Enterprise Banking Multi-Card Khata UI (Apple Wallet & Revolut Architecture) Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Transform the Layali Khata customer balance view into an enterprise-grade banking application interface inspired by Apple Wallet, Revolut Pro, and Bahrain's ila Bank—featuring 1 Personal Khata Card and multiple Mess/Roommate Cards with an interactive 3D card carousel, executive net position header, card-scoped transaction ledgers, and zero-stutter bidirectional morph animations.

**Architecture:** Maintain a persistent single-DOM structure where each account (Personal and Mess groups) is rendered as a luxury physical card with EMV chip, contactless NFC glyphs, and distinct metallic gradients. Users can swipe horizontally through cards in an Apple Wallet-style snapping carousel, which scopes the transaction feed below to the selected card. As the user scrolls down, the selected card seamlessly shrinks into a compact sticky banking pill at the top, and springs open when scrolling back up.

**Tech Stack:** React 19, Tailwind CSS v4, Lucide React icons, Web Speech API (multi-language voice synthesis), HTML5 Touch & Wheel Events, CSS Scroll Snap & GPU transforms.

---

## 1. Executive Banking UI/UX Concept & Visual Design Language

```
┌─────────────────────────────────────────────────────────────┐
│  EXECUTIVE NET POSITION (All Accounts Combined)            │
│ TOTAL OWED: BHD 87.925  •  Personal: 45.200  •  Mess: 42.725 │
└─────────────────────────────────────────────────────────────┘
                             ▼
┌─────────────────────────────────────────────────────────────┐
│ HORIZONTAL 3D LUXURY CARD DECK (Apple Wallet Snap Carousel) │
│                                                             │
│ ┌──────────────────────┐  ┌──────────────────────┐          │
│ │ 💳 PERSONAL KHATA    │  │ 👥 ROOM MESS #12     │  ...     │
│ │ Obsidian Titanium    │  │ Sapphire Blue Metal  │          │
│ │ [EMV] [NFC] •••• 8492│  │ [EMV] [NFC] •••• 3104│          │
│ │ BHD 45.200           │  │ MY SHARE: BHD 34.525 │          │
│ │ Limit: 100.000 (45%) │  │ Room Total: 207.150  │          │
│ │ [Voice] [Pay Personal│  │ [Split List] [Pay]   │          │
│ └──────────────────────┘  └──────────────────────┘          │
│           ●                     ○                   ○       │
└─────────────────────────────────────────────────────────────┘
                             ▼
               (Scroll Down / Swipe Up Gesture)
                             ▼
┌─────────────────────────────────────────────────────────────┐
│ COMPACT STICKY ENTERPRISE HEADER (~132px)                   │
│ Active: [Personal Card ▼]  CPR 880419201   BHD 45.200       │
│ [Voice] [Settle via BenefitPay] [Expand ⤢]                  │
├─────────────────────────────────────────────────────────────┤
│ CARD-SCOPED TRANSACTION LEDGER (Filtered to Active Card)    │
│ 🛒 #INV-84920  Almarai Milk, Khubz, Eggs       +BHD 2.950   │
│ 💳 PAY-40192   BenefitPay Fawri+ Settlement    -BHD 25.000  │
│ 🛒 #INV-84102  Fresh Produce & Fruit           +BHD 8.420   │
└─────────────────────────────────────────────────────────────┘
```

### 1.1 Physical Card Personas & Metaphors

1. **Card 1: Personal Khata Card (Obsidian Titanium & Emerald Glow)**
   - **Metaphor**: Private individual charge card for daily personal groceries, cigarettes, snacks, and single purchases.
   - **Visual Finish**: Deep matte obsidian `#080B11` with frosted slate grain, neon emerald specular edge highlight (`#10B981`), brushed metallic sheen, gold EMV contact chip SVG, contactless NFC wave glyph.
   - **Data Points**:
     - Header: "LAYALI PLATINUM PERSONAL" • Card Brand Pill
     - Card Number Mask: `•••• •••• •••• 8492`
     - Cardholder Name: `Mohammed Al-Doseri` (or localized Arabic/Malayalam)
     - CPR Number: `CPR 880419201`
     - Primary Balance: `BHD 45.200` (Personal Outstanding)
     - Credit Limit Gauge: `BHD 100.000` (45.2% utilized)
     - Quick Actions: `Voice Readout` • `Pay Personal Khata`

2. **Card 2: Primary Mess Card (Royal Sapphire Blue & Cyan Specular Glow)**
   - **Metaphor**: Camp accommodation shared pantry card for bulk room groceries (rice 20kg bags, cooking oil 5L, onions, chicken, gas cylinder).
   - **Visual Finish**: Deep royal navy sapphire `#07132B` to `#0B1E40` with cyan specular border (`#38BDF8`), silver EMV chip SVG, room member pill badge (`6 Roommates`).
   - **Data Points**:
     - Header: "ASKAR CAMP MESS #12" • Room Tag
     - Card Number Mask: `•••• •••• •••• 3104`
     - Primary Balance: `BHD 34.525` ("YOUR INDIVIDUAL SHARE")
     - Secondary Context: `Room Total Debt: BHD 207.150` (Divided by 6)
     - Room Split Status: `4 of 6 Paid • 2 Pending`
     - Quick Actions: `Inspect Room Split` • `Pay Room Share`

3. **Card 3: Secondary Mess Card (Burnished Amber Gold & Bronze Specular Glow)**
   - **Metaphor**: Weekend catering, overtime shift tea pool, or Ramadan special mess.
   - **Visual Finish**: Rich dark bronze/amber `#1A1208` to `#2A1C0B` with warm gold border (`#F59E0B`), gold EMV chip SVG, group badge (`4 Shift Members`).
   - **Data Points**:
     - Header: "OVERTIME TEA & PANTRY MESS"
     - Card Number Mask: `•••• •••• •••• 1088`
     - Primary Balance: `BHD 8.200` ("YOUR SHARE")
     - Secondary Context: `Total Group Bill: BHD 32.800` (Divided by 4)
     - Quick Actions: `Room Split` • `Pay My Share`

---

## 2. Interactive Mechanics & Gesture Flow

### 2.1 Horizontal Card Carousel (Apple Wallet Deck)
- Cards are displayed in a responsive horizontal viewport with `scroll-snap-type: x mandatory`.
- Active card is centered with scale `1.0` and shadow elevation; adjacent cards peek out at the edges (scale `0.94`, opacity `0.75`).
- Paging indicator dots (`Personal • Room #12 • Tea Mess`) show active position and allow one-tap jumping.
- Swiping horizontally immediately switches the active account context:
  - Updates the active card state (`selectedCardIndex`).
  - Smoothly transitions the transactions list below to show transactions **scoped to that specific card**.

### 2.2 Executive Net Position Header
- Sits above the card deck as a high-net-worth banking summary:
  - Total Combined Debt across all personal & mess accounts (e.g. `BHD 87.925`).
  - Breakdown chip pills: `Personal: BHD 45.200` • `Mess Share: BHD 42.725`.
  - Master Action: "Settle All Accounts via BenefitPay Fawri+" button.

### 2.3 The Zero-Stutter Morph Integration
- When the user scrolls down into the transaction feed:
  - The currently active card smoothly animates and morphs into a compact sticky header (`h-[132px]`) at `sticky top-2`.
  - In compact mode, the header displays:
    - Active card identifier badge (`Personal` or `Mess #12`)
    - Customer Name & CPR
    - Card-specific balance
    - Mini dropdown/switcher to toggle between cards without having to scroll all the way back up!
  - When the user scrolls back up to the top (`scrollTop <= 15px`), the compact header automatically and smoothly expands back into the full-screen 3D card carousel ("vice-versa" behavior).

### 2.4 Roommate Split Roster (Enterprise Group Banking)
- Tapping "Inspect Room Split" on any Mess card opens a slide-over sheet or modal displaying the room's live audit ledger:
  - Room Total: `BHD 207.150`
  - Per-Head Share: `BHD 34.525`
  - Roommate List with status:
    * Mohammed Al-Doseri (You): `BHD 34.525` (Pending)
    * Rajesh Kumar: `BHD 34.525` (Paid via BenefitPay)
    * Suresh Nair: `BHD 34.525` (Paid Cash)
    * Ali Hassan: `BHD 34.525` (Pending)
    * Bilal Khan: `BHD 34.525` (Paid via BenefitPay)
    * Tariq Aziz: `BHD 34.525` (Pending)
  - 1-Tap Action: "Share Room Balance & Payment Link on WhatsApp".

---

## 3. Step-by-Step Implementation Tasks

### Task 1: Multi-Card Data Architecture & Preset Extension
**Files:**
- Modify: `askar-khata-pwa/src/pages/CustomerTabPreview.jsx:40-180`
- Target: Define rich multi-card mock structures for all customer presets (Personal Card + Primary Room Mess + Secondary Shift Mess).

**Step 1: Define `MOCK_CARDS` schema per customer**
```javascript
// Each card has type, title, balance, share, limit, theme, and scoped transactions
const customerCards = [
  {
    id: 'card-personal',
    type: 'PERSONAL',
    name: 'Personal Grocery Khata',
    nameAr: 'خاتة المشتريات الشخصية',
    nameMl: 'സ്വകാര്യ പലചരക്ക് അക്കൗണ്ട്',
    cardNumber: '•••• 8492',
    balance: 45.200,
    creditLimit: 100.000,
    theme: 'obsidian',
    transactions: [...]
  },
  {
    id: 'card-mess-12',
    type: 'MESS',
    name: 'Askar Camp Mess #12',
    nameAr: 'ميس سكن عسكر 12',
    nameMl: 'അസ്കർ ക്യാമ്പ് മെസ്സ് 12',
    cardNumber: '•••• 3104',
    myShare: 34.525,
    roomTotal: 207.150,
    membersCount: 6,
    membersPaid: 4,
    theme: 'sapphire',
    roommates: [
      { name: 'Mohammed Al-Doseri (You)', share: 34.525, status: 'PENDING' },
      { name: 'Rajesh Kumar', share: 34.525, status: 'PAID' },
      ...
    ],
    transactions: [...]
  },
  {
    id: 'card-mess-overtime',
    type: 'MESS',
    name: 'Overtime Tea & Kitchen',
    nameAr: 'ميس الشاي الإضافي',
    nameMl: 'ഓവർടൈം ടീ മെസ്സ്',
    cardNumber: '•••• 1088',
    myShare: 8.200,
    roomTotal: 32.800,
    membersCount: 4,
    membersPaid: 3,
    theme: 'amber',
    roommates: [...],
    transactions: [...]
  }
];
```

**Step 2: Verify total net balance aggregation**
- Ensure `totalObligation = personalBalance + sum(messShares)`.

---

### Task 2: Executive Net Position Bar & Summary Metrics
**Files:**
- Modify: `askar-khata-pwa/src/pages/CustomerTabPreview.jsx` (Header section)
- Add enterprise top aggregate bar displaying total consolidated obligation across all accounts.
- Include one-tap "Settle All via BenefitPay" and account breakdown chips.

---

### Task 3: Horizontal 3D Card Carousel with Apple Snapping
**Files:**
- Modify: `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`
- Replace single `<section>` with an enterprise Card Deck Carousel:
  - `<div className="flex overflow-x-auto snap-x snap-mandatory gap-3 py-2 scrollbar-hide">`
  - Each card rendered with metallic borders, EMV Chip SVG, Contactless NFC icon, cardholder details, and balance typography.
  - Active index indicator dots (`●  ○  ○`) with card titles.
  - Card selection event: clicking or swiping to a card updates `activeCardIndex`.

---

### Task 4: Card-Scoped Transaction Feed & Roommate Roster Modal
**Files:**
- Modify: `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`
- Scope recent transactions to the active card:
  - When Personal Card is selected: show personal itemized supermarket slips.
  - When Mess Card is selected: show room pantry slips + Room Split toggle.
- Create the Roommate Audit Sheet component displaying individual roommate payment statuses (`PAID` vs `PENDING`) and WhatsApp payment reminder generator.

---

### Task 5: Zero-Stutter Multi-Card Morph Integration
**Files:**
- Modify: `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`
- When scrolling down:
  - The carousel smoothly collapses into the compact sticky header representing the **currently selected card**.
  - In compact mode, render a sleek compact card selector pill so the user can switch cards while staying compact.
- When scrolling back up to top (`scrollTop <= 15px` with `direction === 'UP'`):
  - Seamlessly re-expands into the full 3D card carousel.

---

### Task 6: Build, Verify, and Live Vercel Deployment
**Files:**
- Bundle check: `npm run build` in `askar-khata-pwa`.
- Deploy: `npx vercel --prod --yes`.
- Verify live at `https://askar-khata-pwa.vercel.app/preview`.
- Safety boundary: Production file `CustomerTab.jsx` remains 100% untouched.

---

## 4. Verification & Review Checkpoints

| Checkpoint | Verification Method | Expected Outcome |
|---|---|---|
| **Multi-Card Carousel** | Mobile touch swipe left/right | Smooth Apple Wallet snap between Personal Card, Mess #12 Card, and Tea Mess Card. |
| **Card Scoping** | Select Personal vs Mess Card | Transaction feed instantly updates to show that specific card's receipts. |
| **Bidirectional Morph** | Scroll down then back up | Active card shrinks smoothly to compact sticky header; scrolling up smoothly re-expands the deck. |
| **Roommate Split Ledger** | Tap "Inspect Room Split" on Mess Card | Roommate roster sheet opens with live payment statuses and WhatsApp share link. |
| **Camp Privacy Mode** | Tap Eye icon | All balances across all cards mask to `••••••`. |
