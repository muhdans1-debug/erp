# How to Generate the Signed `layali-release.aab` (Android App Bundle)

Follow these simple steps to generate the official signed `.aab` file ready for upload to Google Play Console.

---

### Step 1: Open PWABuilder
1. Go to **[PWABuilder.com](https://www.pwabuilder.com)** in your web browser.
2. Enter your live PWA URL:
   ```text
   https://askar-khata-pwa.vercel.app
   ```
3. Click **Start**.

---

### Step 2: Package for Android
1. Click **Package For Stores** ➔ Select **Android**.
2. Configure App Options:
   - **Package ID / App ID:** `bh.layali.app`
   - **App Name:** `Layali — Supermarket & Khata`
   - **Short Name:** `Layali`
   - **Start URL:** `/?source=twa`
   - **Theme Color:** `#059669`
   - **Background / Splash Color:** `#022c22`
   - **Display Mode:** `Standalone`

---

### Step 3: Attach Your Signing Keystore
Under the **Signing Key** section:
1. Select: **"Use my existing key"** (or "Upload signing key").
2. Upload the keystore file from your computer:
   - File path: `keys/layali-release-key.jks`
3. Enter Key Credentials:
   - **Key Alias:** `layali-playstore`
   - **Key Password:** `LayaliAskar2026SecureKey`
   - **Store Password:** `LayaliAskar2026SecureKey`

---

### Step 4: Download the Signed Package
1. Click **Generate Package**.
2. PWABuilder will build and compile the package in the cloud in under 60 seconds.
3. Download the resulting zip file.
4. Inside the zip, you will find:
   - `app-release.aab` ➔ **Upload this file directly to Google Play Console!**
   - `app-release.apk` ➔ (Optional: install directly on your Android phone right now to test).

---

### Step 5: Upload to Google Play Console
Follow the step-by-step questionnaire answers in [PLAYSTORE_CONSOLE_SUBMISSION_GUIDE.md](file:///c:/Users/ACER/Desktop/erp/playstore-release/PLAYSTORE_CONSOLE_SUBMISSION_GUIDE.md).
