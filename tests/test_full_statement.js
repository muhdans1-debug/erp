import { chromium } from 'playwright';
import path from 'path';

const ARTIFACT_DIR = 'C:/Users/ACER/.gemini/antigravity/brain/58731508-f2b1-4a40-96cb-dd0e6753e404';

async function verifyFullList() {
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2
  });
  const page = await context.newPage();
  await page.goto('https://askar-khata-pwa.vercel.app/tab/demo?dev_mode=1', { waitUntil: 'networkidle' });

  // Click "See all >"
  const seeAllBtn = page.getByText(/See all/i);
  await seeAllBtn.click();
  await page.waitForTimeout(600);

  const fullListPath = path.join(ARTIFACT_DIR, 'prod_full_statement_deposit.png');
  await page.screenshot({ path: fullListPath, fullPage: false });
  console.log(`📸 Saved full statement screenshot: ${fullListPath}`);

  await browser.close();
}

verifyFullList().catch(console.error);
