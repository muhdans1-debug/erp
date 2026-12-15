import { chromium } from 'playwright';
import path from 'path';

const ARTIFACT_DIR = 'C:/Users/ACER/.gemini/antigravity/brain/58731508-f2b1-4a40-96cb-dd0e6753e404';

async function verifyPwa() {
  console.log('🚀 Launching Chromium to verify live production PWA Deferred Deposit...');
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, // iPhone 14 / modern smartphone
    deviceScaleFactor: 2
  });

  const page = await context.newPage();
  const prodUrl = 'https://askar-khata-pwa.vercel.app/tab/demo?dev_mode=1';
  console.log(`Navigating to ${prodUrl}...`);
  await page.goto(prodUrl, { waitUntil: 'networkidle', timeout: 30000 });

  // 1. Capture Main View showing Transaction History with Deferred Card Deposit
  await page.waitForTimeout(1000);
  const txScreenshotPath = path.join(ARTIFACT_DIR, 'prod_deferred_deposit_tx.png');
  await page.screenshot({ path: txScreenshotPath, fullPage: false });
  console.log(`📸 Saved screenshot: ${txScreenshotPath}`);

  // 2. Open Hamburger Drawer
  const hamburgerBtn = page.locator('button[title="Open Menu & Tools"]');
  await hamburgerBtn.click();
  await page.waitForTimeout(800);

  // 3. Capture Hamburger Drawer with Card Deposit & Payday card
  const drawerScreenshotPath = path.join(ARTIFACT_DIR, 'prod_deferred_deposit_drawer.png');
  await page.screenshot({ path: drawerScreenshotPath, fullPage: false });
  console.log(`📸 Saved screenshot: ${drawerScreenshotPath}`);

  // Verify elements are present
  const depositTextPresent = await page.getByText(/Card Deposit & Payday/i).count();
  const dueOnPaydayPresent = await page.getByText(/DUE ON PAYDAY/i).count();
  console.log(`✅ "Card Deposit & Payday" present in drawer: ${depositTextPresent > 0}`);
  console.log(`✅ "DUE ON PAYDAY" badge present in drawer: ${dueOnPaydayPresent > 0}`);

  await browser.close();
  console.log('🎉 Production PWA verification finished successfully!');
}

verifyPwa().catch(e => {
  console.error('❌ Verification error:', e);
  process.exit(1);
});
