# Vercel to Google Play Store Master Implementation Plan (Revised)

> **Execution Directive:** Strictly follow Google Play Store Policies (2024–2026). Exclude all placeholder / "Coming Soon" elements to comply with Google's *Minimum Functionality* policy. Maintain a hidden, future-proof architectural base for Grocery & Delivery.

---

## 1. Executive Summary & Core Objectives

- **Primary Goal:** Convert the live Vercel-hosted Layali PWA (`https://askar-khata-pwa.vercel.app`) into an official, signed Android App Bundle (`.aab`) and publish it on the Google Play Store via Google's official **Trusted Web Activity (TWA)** standard.
- **Customer Value Proposition (Active Features Only):**
  1. **💳 My Khata Portal:** Live grocery credit ledger, itemized slips, real-time balance, BenefitPay instant QR settlements, and official monthly PDF statements.
  2. **🎁 Digital Loyalty & Discount Card:** Instant digital barcode & QR for cashier scanning at the checkout register, loyalty tier rewards, and zero-touch Counter Pass.
- **Strict Policy Requirement — NO Placeholders:**
  - Any "Coming Soon" banners, placeholder grocery delivery catalogs, or inactive order buttons are **COMPLETELY HIDDEN / EXCLUDED**.
  - Google Play policy strictly rejects apps under construction or with non-functional placeholders ("Minimum Functionality Policy").
- **Future Delivery Foundation (Code-Level Base):**
  - App package naming (`bh.layali.app`), store categorization (`Shopping`), and data schemas are future-proofed.
  - Delivery features remain behind a closed feature flag (`SHOW_DELIVERY = false`) so they can be activated instantly via Over-The-Air (OTA) Vercel deployment whenever desired without requiring a new Play Store review.

---

## 2. Google Play Store Policy & Compliance Audit

| Policy Area | Google Play Rule | Layali App Compliance Strategy |
| :--- | :--- | :--- |
| **Minimum Functionality** | Apps must provide immediate, active utility; no "under construction" or "coming soon" placeholders allowed. | **Fully Compliant**: App is purely functional (Khata + Digital Loyalty Card). Delivery placeholders are 100% removed. |
| **Financial / Loan Restrictions** | Personal loan / lending apps require Central Bank licenses and declaration forms. | **Fully Compliant**: App is classified under **`Shopping` / `Food & Drink`** as a store customer account portal for retail groceries, NOT a financial lending institution. |
| **In-App Billing (15–30% Cut)** | Digital goods require Google Play Billing; physical goods are exempt. | **Fully Compliant**: BenefitPay settlements pay for physical supermarket groceries and daily provisions, which are **100% exempt** from Google Play Billing under Play Policy Section 3. |
| **Offline Capability** | Apps must handle offline states gracefully without showing raw Chrome network errors. | **Fully Compliant**: `sw.js` caches the app shell, branding, and offline fallback screens. |
| **Privacy & Data Deletion** | Apps collecting personal info must provide live privacy policy and web deletion URL. | **Fully Compliant**: Deployed on Cloudflare Edge: `/privacy` and `/data-deletion`. |
| **New Developer 14-Day Testing Rule** | Personal Play Console accounts created after Nov 13, 2023 must run a 14-day closed test with at least 12–20 opt-in testers before production. | **Planned**: Closed testing track will be set up with 12–20 trusted store patrons/staff before production promotion. |

---

## 3. High-Level Technical Architecture

```mermaid
flowchart TD
    subgraph Vercel_PWA["Vercel Hosted PWA (askar-khata-pwa.vercel.app)"]
        A["Active Tab 1: Khata Ledger & BenefitPay"]
        B["Active Tab 2: Digital Loyalty & Discount Barcode"]
        C["Service Worker (sw.js) Offline Cache"]
        D["Web App Manifest (manifest.json)"]
        E["Asset Links (/.well-known/assetlinks.json)"]
        F["Hidden Flag: SHOW_DELIVERY = false"]
    end

    subgraph Native_Android["Google Play Store TWA Shell (bh.layali.app)"]
        G["Android App Bundle (.aab)"]
        H["Signed with Release Keystore (RSA 2048)"]
        I["Trusted Web Activity Engine"]
    end

    subgraph Store_Patrons["Customer Android Devices"]
        J["Native App Experience (No Browser Bar)"]
        K["Instant Over-The-Air (OTA) Updates on Vercel Push"]
    end

    D --> G
    C --> G
    E <-->|SHA-256 Verification| H
    H --> G
    G --> I
    I --> J
    Vercel_PWA -.->|Live OTA Updates| J
```

---

## 4. Phase-by-Phase Implementation Roadmap

### Phase 1: PWA & Manifest Play Store Optimization (Immediate)
- **Task 1.1: Web App Manifest (`manifest.json`)**
  - Set `id: "/?source=twa"`.
  - Set `name: "Layali — Supermarket & Khata"`.
  - Set `short_name: "Layali"`.
  - Set `categories: ["shopping", "business"]`.
  - Ensure 192x192 and 512x512 icons (standard and maskable) are linked.
- **Task 1.2: Google Play-Compliant Offline Service Worker (`sw.js`)**
  - Replace current unregister kill-switch with lightweight offline cache for app shell and assets.
  - Guarantees zero "No Internet" raw browser error when offline.
- **Task 1.3: Verification Build**
  - Run `npm run build` in `askar-khata-pwa` to verify bundle integrity.

### Phase 2: Cryptographic Keystore & Digital Asset Links
- **Task 2.1: Generate Production Release Keystore**
  - Command: Java `keytool` generates `keys/layali-release-key.jks` with alias `layali-playstore`.
  - Key properties: RSA 2048-bit, 10,000 days validity.
  - Secure storage: Added to `.gitignore` to prevent secret leaks.
- **Task 2.2: Extract Certificate SHA-256 Fingerprint**
  - Run `keytool -list -v` to obtain the SHA-256 fingerprint.
- **Task 2.3: Deploy Digital Asset Links (`.well-known/assetlinks.json`)**
  - Create `askar-khata-pwa/public/.well-known/assetlinks.json` mapping `bh.layali.app` to the SHA-256 fingerprint.
  - Deploy to Vercel and verify HTTP 200 with `application/json`.

### Phase 3: Package Android App Bundle (`.aab`)
- **Task 3.1: Package via Trusted Web Activity (TWA)**
  - Application ID: `bh.layali.app`
  - Target Android SDK: 34+ (Android 14 / 15)
  - Splash screen color: `#022c22`
  - Theme color: `#059669`
  - Output: `layali-release.aab`
- **Task 3.2: Verify Local APK / AAB Installation**
  - Verify that the app launches in full standalone mode with no Chrome URL bar.

### Phase 4: Google Play Console Setup & Compliance Submission
- **Task 4.1: Store Listing Information**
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
- **Task 4.2: Policy Declarations**
  - Privacy Policy: `https://askar-edge-api.layali-askar-pos.workers.dev/privacy`
  - Data Deletion: `https://askar-edge-api.layali-askar-pos.workers.dev/data-deletion`
  - Content Rating: Everyone (3+)
  - Ads: No ads
  - App Access: Provide demo customer link (`demo_customer`)
  - Target Audience: 18+
- **Task 4.3: Testing Track & Production Promotion**
  - Deploy `.aab` to Internal Testing track.
  - Complete 14-day testing period if required by Play Console.
  - Promote to Production rollout.

---

## 5. Future Delivery Expansion (Behind-the-Scenes Architecture)

When you decide to launch online grocery delivery in the future:
1. **Zero App Store Re-submission:** Because the TWA app runs from Vercel, simply toggle `SHOW_DELIVERY = true` in the codebase.
2. **Catalog & Cart UI:** Unhide the grocery ordering catalog and delivery address selector.
3. **Instant Rollout:** Every customer who already downloaded the app from Google Play Store will instantly see the new Delivery section without needing to download any app update from the Play Store!

---

## 6. Verification & Action Checklist

- [ ] Manifest updated with `id: "/?source=twa"` and `categories: ["shopping", "business"]`
- [ ] Service worker upgraded to support offline caching fallback
- [ ] Delivery placeholders completely absent from UI
- [ ] Keystore `keys/layali-release-key.jks` generated
- [ ] SHA-256 fingerprint extracted and added to `assetlinks.json`
- [ ] Vercel deployment of `assetlinks.json` verified
- [ ] Signed `.aab` package compiled for Play Console upload
