# Master Plan: Peeking Card Carousel Overlap (Swipe Signifier)

> **Feature Request**: In the card carousel, display a small piece of the 2nd card overlapping/peeking behind or beside the 1st card so the customer naturally understands the card is swipeable.  
> **Target File**: `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`  
> **Safety Rule**: `CustomerTab.jsx` remains 100% untouched.  
> **Live Preview**: [https://askar-khata-pwa.vercel.app/preview](https://askar-khata-pwa.vercel.app/preview)  

---

## 1. UX Principle: Physical Affordance & Swipe Intent

In mobile interface design (Apple Wallet, Revolut, Linear), an element that completely fills the screen to the margins with 0px peeking gives **zero visual signifier** that horizontal content exists off-screen. Users often assume the card is static.

By having a **16px–24px sliver of the next physical card peek out** from the edge:
1. **Immediate Discovery**: Customers instantly perceive depth, layers, and the presence of another account card.
2. **Natural Swipe Reflex**: The user's thumb instinctively swipes across to reveal the next card.
3. **Tactile Interaction**: Tapping the peeking sliver directly activates that card.

```
┌─────────────────────────────────────────────────────────────┐
│  ACTIVE CARD (Obsidian Personal Khata)      │ PEEKING CARD  │
│  [EMV] [NFC]                  CPR 880419201 │ (Mess #12)    │
│                                             │               │
│  Personal Outstanding Balance               │ ┌──────────┐  │
│  BHD 45.200                                 │ │ Royal    │  │
│  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━╸              │ │ Sapphire │  │
│                                             │ │ Rim Glow │  │
│  [  ●  ○  ○  ]                              │ │          │  │
│  [⚡ At Counter]  [Voice]  [Pay Fawri+]     │ │          │  │
└─────────────────────────────────────────────┴─┴──────────┴──┘
```

---

## 2. Technical Implementation Architecture

### A. Dynamic Peeking Card Selection
- When on **Card 0 (Personal Khata)**: Next card (`cards[1]` - Mess #12 Sapphire) peeks out on the **right**.
- When on **Card 1 (Mess #12)**: Next card (`cards[2]` - Overtime Amber) peeks on the right; previous card (`cards[0]`) peeks on the left.
- When on **Card 2 (Overtime Mess)**: Previous card (`cards[1]` - Mess #12) peeks on the **left**.

### B. Optical Dimensions & Styling
- The card track container has `relative flex items-center justify-center`.
- **Active Card**: Takes `w-full` or `flex-1` with rounded 32px squircle corners, specular highlight, and 3D flipper capability.
- **Peeking Card Edge**:
  - Width: `w-5` to `w-7` (18px–24px).
  - Height: `h-[92%]` of active card height, vertically centered (`top-1/2 -translate-y-1/2`).
  - Position: `absolute -right-3 sm:-right-4` (or left for previous card).
  - Background: Inherits the next card's authentic dark metallic gradient (`from-[#08152B] to-[#02050E]` for Sapphire, `from-[#221505] to-[#070401]` for Amber).
  - Border: Next card's fluorescent border glow (`border-cyan-500/40` or `border-amber-500/40`) with 24px squircle outer corner.
  - Interactive: Tapping the peeking edge smoothly triggers `handleNextCard()` / `handlePrevCard()`.

### C. 60 FPS Morph Integrity
- When scrolling down into transactions, the peeking edge smoothly fades out (`opacity: isCompact ? 0 : 1`), while the active card collapses into the sticky compact header without stutter.
