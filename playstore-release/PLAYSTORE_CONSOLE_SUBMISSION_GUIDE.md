# Google Play Console Submission & Compliance Guide
## Layali Supermarket & Khata App (`bh.layali.app`)

Follow this exact field-by-field guide when completing the Google Play Console submission.

---

## 1. App Creation
- **App name:** `Layali Coldstore` *(Removed "Credit" so Play Console does not classify the app as Financial Services under a Personal developer account)*
- **App category:** `Shopping`
- **Default language:** `English (United States)` *(or Arabic)*
- **App or game:** `App`
- **Free or paid:** `Free`
- Accept Declarations:
  - Developer Program Policies: ✅ Checked
  - US Export Laws: ✅ Checked

---

## 2. Policy & App Content Tasks (Dashboard Checklist)

### A. Privacy Policy
- **Privacy Policy URL (PWA / Custom Domain):**  
  `https://askar-khata-pwa.vercel.app/privacy` (or `https://askar-khata-pwa.vercel.app/privacy.html`)

### B. App Access
- **Option:** Select `"All or some functionality is restricted"`
- **Add credential:**
  - Name: `Demo Customer Account`
  - Username / Phone: `demo_customer` *(or shop phone `33419252`)*
  - Password / Instructions:  
    `No password required. The app opens directly to customer Khata tab. Reviewers can test by typing demo_customer in lookup.`

### C. Ads
- **Does your app contain ads?** Select: `"No, my app does not contain ads"`

### D. Content Rating Questionnaire
- **Category:** `Utility, Productivity, Communication, or Other`
- **Questions:**
  - Violence / Blood: `No`
  - Sexuality / Nudity: `No`
  - Offensive Language: `No`
  - Controlled Substances: `No`
  - Promotion of gambling / real-money loans: `No`
- **Rating Output:** Everyone (3+) / PEGI 3 / USK 0.

### E. Target Audience and Content
- **Target age groups:** `18 and over`
- **Appeal to children:** `No`

### F. Financial Features Declaration
- **Does your app provide financial services or personal loans?**
- Select: `"My app does not provide financial features covered by this policy"`
- *Explanation:* The app is a retail grocery store customer loyalty card and purchase record ledger for in-store purchases at Layali Cold Store in Askar, Bahrain. It does not provide banking, loans, or investments.

### G. Data Safety Form
- **Data collected:**
  - **Name & Phone number**: Under *Personal info* (Used for account identification and WhatsApp billing statements; not shared with third parties).
  - **Purchase History**: Under *Financial info* (Retail grocery receipts and store member balance; encrypted in transit).
- **Data security practices:**
  - All data is encrypted in transit over HTTPS (TLS 1.3).
  - Users can request deletion of their data at:  
    `https://askar-edge-api.layali-askar-pos.workers.dev/data-deletion`

---

## 3. Store Listing Assets

### Text Assets
- **Short description** (80 chars max):  
  `Digital grocery Khata tab, itemized receipts, and store loyalty card.`
- **Full description**:
  ```text
  Layali is the official customer member tab and digital loyalty card app for patrons of Layali Cold Store in Askar, Kingdom of Bahrain.

  Key Features:
  • Real-time grocery tab balance and itemized receipt history
  • Tap-to-flip Digital Counter Pass & Loyalty Card for cashier scanning
  • Instant counter receipt & balance synchronization
  • Download official tax-compliant monthly PDF statements
  • Automated WhatsApp notification synchronization
  • Zero clutter, lightning-fast, and secure access
  ```

### Graphic Assets
- **App Icon:** `512 x 512 PNG` (Upload `playstore-release/layali-playstore-icon-512x512.png` / `askar-khata-pwa/public/pwa-512x512.png`).
- **Feature Graphic:** `1024 x 500 PNG/JPEG` (Upload `playstore-release/layali-feature-graphic-1024x500.png`).
- **Phone Screenshots:** At least 2 screenshots of the customer tab and digital loyalty card.

---

## 4. App Bundle Upload & Release
1. Go to **Release** ➔ **Testing** ➔ **Internal testing** (or **Closed testing**).
2. Click **Create new release**.
3. Upload `askar-khata-pwa/android/app/build/outputs/bundle/release/app-release.aab`.
4. Release name: `1.4.11 (151)`.
5. Release notes:
   ```text
   Official Play Store release of Layali Coldstore Customer Khata & Loyalty Card (v1.4.11).
   - Updated Store Loyalty & Member Tab terminology for Shopping category
   - New Layali Coldstore Sapphire Basket app icon & branding
   - Real-time grocery balance ledger and itemized receipts
   - Tap anywhere on the card to flip to the Digital Cashier Scan Pass
   - Streamlined counter-only ledger & card freeze security
   ```
6. Click **Save** ➔ **Review Release** ➔ **Start rollout**.
