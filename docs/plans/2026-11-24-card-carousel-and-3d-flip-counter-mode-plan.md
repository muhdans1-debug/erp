# Master Plan: Card Carousel, 3D Card Flip & "I'm At Counter" Mode

> **Feature Request**: Replace card switcher tabs with an interactive **Card Carousel**, add a **3D Card Flip** on the Personal Card to expose a cashier-scannable QR code, and build a dedicated **"I Am At Counter"** express mode.  
> **Target File**: `askar-khata-pwa/src/pages/CustomerTabPreview.jsx`  
> **Safety Rule**: `CustomerTab.jsx` remains 100% untouched.  
> **Preview URL**: [https://askar-khata-pwa.vercel.app/preview](https://askar-khata-pwa.vercel.app/preview)  

---

## 1. Objectives & User Experience Flow

```mermaid
graph TD
    A[Customer Opens PWA] --> B[Card Carousel: Swipe Left/Right between Personal, Mess #12, Overtime Cards]
    B --> C[Tap 'I am at Counter' or 'Flip Card' on Personal Card]
    C --> D[Card Flips 3D 180° in Realtime]
    D --> E[Back Face: High-Contrast Scannable QR Code + Beacon Active]
    E --> F[Cashier Scans QR at Layali Supermarket POS]
    E --> G[Tap 'Flip Back to Balance' to Return]
    B --> H[Scroll Down: Active Card Morphs into Sticky Compact Header]
```

### Key Capabilities:
1. **True Card Carousel**:
   - Instead of static tab buttons, cards are arranged in a horizontal swipeable carousel.
   - Supports touch swipe (`touchStart`, `touchMove`, `touchEnd`), desktop arrow navigation (`Prev`, `Next`), and active indicator pips (`Card 1 of 3`).
   - Peeking neighboring cards or smooth snap-scrolling.
   - Synchronizes seamlessly with the card-scoped transaction ledger below.

2. **Realistic 3D Card Flip**:
   - Hardware-accelerated CSS 3D transform (`perspective: 1000px`, `transform-style: preserve-3d`, `rotateY(180deg)`).
   - **Front Face**: EMV Gold Chip, Contactless NFC, Civil ID badge, Hero Balance, Limit gauge, Quick Pay, and "⚡ I'm at Counter" button.
   - **Back Face**: Magnetic stripe, CBB security signature, high-contrast white optical QR tile (`CUST-8492 • CPR 880419201`), dynamic checkout PIN, and flip-back controls.

3. **"I Am At Counter" (أنا عند الكاشير) Express Mode**:
   - One-tap button on the card: `⚡ I'm at Counter`.
   - Flips card to the QR back face immediately.
   - Activates a 90-second countdown beacon (`Counter Session: Station #01 Active`).
   - Multi-language voice announcement ("Counter pass ready for scanning" / "البطاقة جاهزة للمسح").
   - Brightness alert banner ensuring reliable barcode laser capture under supermarket lighting.

---

## 2. Technical Architecture & State Machine

### A. Component States:
```jsx
// Carousel Active Card Index (0: Personal, 1: Mess #12, 2: Overtime)
const [activeCardIndex, setActiveCardIndex] = useState(0);

// 3D Card Flip State (true = back of card showing QR; false = front balance)
const [isCardFlipped, setIsCardFlipped] = useState(false);

// "I Am At Counter" Session State
const [isCounterActive, setIsCounterActive] = useState(false);
const [counterSecondsLeft, setCounterSecondsLeft] = useState(90);

// Touch drag velocity tracker for horizontal carousel swipe
const carouselTouchStartX = useRef(0);
const carouselTouchLastX = useRef(0);
```

### B. 3D Flip CSS Specification:
```css
.card-3d-scene {
  perspective: 1200px;
}
.card-3d-flipper {
  transform-style: preserve-3d;
  transition: transform 600ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.card-face-front,
.card-face-back {
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
}
.card-face-back {
  transform: rotateY(180deg);
}
```

---

## 3. Implementation Steps

1. **Step 1: 3D Flip Physics & Back Face Design**:
   - Create the back-of-card layout (magnetic stripe, high-contrast QR square, counter beacon telemetry, signature line).
   - Connect `isCardFlipped` state to the card flip button.
2. **Step 2: "I Am At Counter" Mode**:
   - Add the `⚡ I'm at Counter` trigger button on the front of the Personal card.
   - Add countdown timer (90s) with auto-reset when expired or dismissed.
   - Add speech synthesizer confirmation for audio feedback.
3. **Step 3: Horizontal Carousel Navigation**:
   - Implement horizontal swipe detection on the card container so dragging left/right transitions between cards smoothly.
   - Add elegant prev/next arrows and carousel indicator dots (`Card 1 of 3: Personal Khata Card`).
4. **Step 4: Build & Deploy**:
   - Run Vite build to ensure zero errors.
   - Deploy live to Vercel and verify on mobile viewports.
