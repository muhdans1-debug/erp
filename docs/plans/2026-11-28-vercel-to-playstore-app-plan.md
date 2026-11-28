# Vercel to Google Play Store Master Implementation Plan (Revised)

> **Execution Directive:** Strictly follow Google Play Store Policies (2024–2026). Exclude all placeholder / "Coming Soon" elements to comply with Google's *Minimum Functionality* policy. Maintain a hidden, future-proof architectural base for Grocery & Delivery. Implement Sustainable Zero-Logout Architecture.

---

## 1. Executive Summary & Core Objectives

- **Primary Goal:** Convert the live Vercel-hosted Layali PWA (`https://askar-khata-pwa.vercel.app`) into an official, signed Android App Bundle (`.aab`) and publish it on the Google Play Store via Google's official **Trusted Web Activity (TWA)** standard.
- **Simultaneous Operation:** Both the Vercel PWA and the Google Play Store App operate simultaneously on a unified live backend. Customers opening WhatsApp links open the web version or app automatically; store regulars use the installed app.
- **Customer Value Proposition (Active Features Only):**
  1. **💳 My Khata Portal:** Live grocery credit ledger, itemized slips, real-time balance, BenefitPay instant QR settlements, and official monthly PDF statements.
  2. **🎁 Digital Loyalty & Discount Card:** Instant digital barcode & QR for cashier scanning at the checkout register, loyalty tier rewards, and zero-touch Counter Pass.
- **Zero-Logout Sustainability Guarantee:** Permanent storage lock and triple-layer persistence eliminate the session drop / auto-logout issue experienced on web browsers.

---

## 2. Root Cause Analysis: Why Web PWAs Log Out & How Play Store Solves It

| Problem in Web Browser PWA | Technical Root Cause | How Google Play Store App Solves It Permanently |
| :--- | :--- | :--- |
| **Random Logouts After 7 Days** | Safari / iOS ITP (Intelligent Tracking Prevention) and Android Chrome delete `localStorage` and `cookies` if a web tab is inactive for 7 days. | **Dedicated Native App Storage**: Android grants installed Play Store apps protected, permanent app storage that is **never** cleared automatically. |
| **WhatsApp In-App Browser Sandbox** | When a customer taps a statement link in WhatsApp, WhatsApp opens an ephemeral, temporary in-app webview with sandboxed storage that drops session tokens on close. | **Deep-Link Intent Handlers**: With Digital Asset Links, WhatsApp links open **directly inside the native Layali app** instead of an ephemeral webview, preserving identity forever. |
| **Browser "Clear Cache" Wipes Login** | When a user clears Chrome/Safari browsing history, all website `localStorage` is wiped. | **Isolated App Profile**: The Play Store app's data directory is completely isolated from Chrome browsing history. Clearing Chrome history does NOT touch the Layali App! |
| **OS Memory Pressure Eviction** | Mobile operating systems evict "best-effort" browser storage when phone storage is low. | **`navigator.storage.persist()`**: Locks app storage with OS-level high priority, preventing memory eviction. |

---

## 3. Triple-Lock Session Architecture (`persistentVault.js`)

To guarantee that neither the Vercel PWA nor the Play Store app ever logs the user out:

```mermaid
flowchart TD
    A["Customer Opens App / Link"] --> B{"Check Layer 1:<br/>LocalStorage"}
    B -->|"Found"| Z["Instant Direct Render<br/>(/tab/customerId)"]
    B -->|"Cleared by Browser"| C{"Check Layer 2:<br/>10-Year Cookie"}
    C -->|"Found"| Y["Auto-Heal LocalStorage<br/>& Direct Render"]
    C -->|"Cleared by Browser"| D{"Check Layer 3:<br/>IndexedDB Vault"}
    D -->|"Found"| X["Auto-Heal All Layers<br/>& Direct Render"]
    D -->|"New Phone / First Visit"| E["Lookup by Mobile / CPR"]
    E --> F["persistCustomerSession()<br/>Writes to All 3 Layers"]
    F --> G["navigator.storage.persist()<br/>OS Storage Lock"]
```

1. **Layer 1 (LocalStorage)**: Fast synchronous access (0ms boot) for instant render without loading screens.
2. **Layer 2 (10-Year HTTP Cookie)**: Shared across subdomains and webviews with `max-age=315360000; SameSite=Lax`.
3. **Layer 3 (Durable IndexedDB Vault)**: Binary key-value database immune to cookie length caps and standard browser cache purges.
4. **Auto-Healing Engine**: If any layer is wiped by the operating system, reading from an intact layer immediately writes back and repairs the missing layers.

---

## 4. Google Play Store Policy & Compliance Audit

| Policy Area | Google Play Rule | Layali App Compliance Strategy |
| :--- | :--- | :--- |
| **Minimum Functionality** | Apps must provide immediate, active utility; no "under construction" or "coming soon" placeholders allowed. | **Fully Compliant**: App is purely functional (Khata + Digital Loyalty Card). Delivery placeholders are 100% removed. |
| **Financial / Loan Restrictions** | Personal loan / lending apps require Central Bank licenses and declaration forms. | **Fully Compliant**: App is classified under **`Shopping` / `Food & Drink`** as a store customer account portal for retail groceries, NOT a financial lending institution. |
| **In-App Billing (15–30% Cut)** | Digital goods require Google Play Billing; physical goods are exempt. | **Fully Compliant**: BenefitPay settlements pay for physical supermarket groceries and daily provisions, which are **100% exempt** from Google Play Billing under Play Policy Section 3. |
| **Offline Capability** | Apps must handle offline states gracefully without showing raw Chrome network errors. | **Fully Compliant**: `sw.js` caches the app shell, branding, and offline fallback screens. |
| **Privacy & Data Deletion** | Apps collecting personal info must provide live privacy policy and web deletion URL. | **Fully Compliant**: Deployed on Cloudflare Edge: `/privacy` and `/data-deletion`. |
| **New Developer 14-Day Testing Rule** | Personal Play Console accounts created after Nov 13, 2023 must run a 14-day closed test with at least 12–20 opt-in testers before production. | **Planned**: Closed testing track will be set up with 12–20 trusted store patrons/staff before production promotion. |

---

## 5. Phase-by-Phase Implementation Roadmap

### Phase 1: PWA & Manifest Play Store Optimization (Completed)
- **Task 1.1: Web App Manifest (`manifest.json`)**: Configured with `id: "/?source=twa"`, `categories: ["shopping", "business"]`.
- **Task 1.2: Offline Service Worker (`sw.js`)**: Implemented network-first caching with offline fallback.
- **Task 1.3: Persistent Vault Integration**: Built `persistentVault.js` with Triple-Lock persistence and auto-healing in `App.jsx`, `CustomerTab.jsx`, and `HomeLookup.jsx`.

### Phase 2: Cryptographic Keystore & Digital Asset Links (Completed)
- **Task 2.1: Release Keystore Generated**: `keys/layali-release-key.jks` (RSA 2048-bit, 10,000 days validity, alias: `layali-playstore`).
- **Task 2.2: Certificate Fingerprint Extracted**:
  `SHA-256: 52:18:30:ED:83:5F:A0:E3:BE:9B:C3:94:BB:AD:BA:FA:82:DE:69:3B:9A:59:91:56:E8:B7:3C:AB:3E:8F:0B:75`
- **Task 2.3: Asset Links Configured**: `askar-khata-pwa/public/.well-known/assetlinks.json` created and Vercel routing verified.

### Phase 3: Android App Bundle (`.aab`) Packaging (Ready for Execution)
- **Task 3.1: Package via Trusted Web Activity (TWA)**:
  - Application ID: `bh.layali.app`
  - Target Android SDK: 34+ (Android 14 / 15)
  - Splash screen color: `#022c22`
  - Theme color: `#059669`
  - Output: `layali-release.aab`
- **Task 3.2: Verify Local APK / AAB Installation**:
  - Test on Android device: launches in full standalone mode with no Chrome URL bar and permanent login state.

### Phase 4: Google Play Console Submission & Launch
- **Task 4.1: Store Listing Information**:
  - **App Title:** `Layali — Supermarket & Khata`
  - **Category:** `Shopping` (Tags: Grocery, Retail, Loyalty Card)
  - **Short Description:** `Digital grocery Khata ledger, loyalty discount card, and BenefitPay portal.`
  - **Full Description:**
    ```text
    Layali is the official customer ledger and digital loyalty card app for patrons of Layali Cold Store in Askar, Kingdom of Bahrain.

    Key Features:
    • Real-time grocery credit balance and transaction history
    • Digital Loyalty & Discount Card for cashier barcode scanning
    • Instant BenefitPay QR payment settlements
    • Download official tax-compliant monthly PDF billing statements
    • Automated WhatsApp notification synchronization
    • Zero clutter, lightning-fast, and secure access
    ```
- **Task 4.2: Policy Declarations**:
  - Privacy Policy: `https://askar-edge-api.layali-askar-pos.workers.dev/privacy`
  - Data Deletion: `https://askar-edge-api.layali-askar-pos.workers.dev/data-deletion`
  - Content Rating: Everyone (3+)
  - Ads: No ads
  - App Access: Provide demo customer link (`demo_customer`)
  - Target Audience: 18+
- **Task 4.3: Testing Track & Production Promotion**:
  - Deploy `.aab` to Internal Testing track.
  - Complete 14-day testing period if required by Play Console.
  - Promote to Production rollout.

---

## 6. Key Takeaways
1. **Zero Auto-Logout**: Triple-Lock persistence (LocalStorage + 10-Yr Cookie + IndexedDB + `storage.persist`) prevents session loss on mobile browsers and Android.
2. **Permanent Play Store Profile**: Google Play app runs in an isolated native profile that never expires or gets cleared by browser cache wipes.
3. **Seamless Coexistence**: Both the Vercel website and the Play Store app operate simultaneously with live real-time sync.
