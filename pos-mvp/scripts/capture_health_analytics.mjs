// pos-mvp/scripts/capture_health_analytics.mjs
import { chromium } from 'playwright';
import path from 'path';

const OUT_DIR = path.resolve('C:/Users/ACER/.gemini/antigravity/brain/58731508-f2b1-4a40-96cb-dd0e6753e404');

async function capture() {
  console.log('Launching browser to capture Health Analytics view...');
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 1050 }
  });

  const page = await context.newPage();
  console.log('Navigating to local back-office dashboard at http://localhost:3000/admin/ ...');
  await page.goto('http://localhost:3000/admin/?tab=health', { waitUntil: 'networkidle' });

  // Handle PIN Auth if required (Manager PIN: 9999)
  try {
    const pinInputs = await page.$$('input[type="password"], input[type="text"]');
    if (pinInputs.length > 0) {
      console.log('Entering manager PIN 9999...');
      await pinInputs[0].fill('9999');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1000);
    }
  } catch (_) {}

  await page.waitForTimeout(2000);

  // Click the "Hourly Performance & Downtime Forensics" sub-tab button
  try {
    const analyticsBtn = await page.getByText('Hourly Performance & Downtime Forensics');
    if (await analyticsBtn.isVisible()) {
      console.log('Switching to Hourly Performance & Downtime Analytics tab...');
      await analyticsBtn.click();
      await page.waitForTimeout(2000);
    }
  } catch (err) {
    console.warn('Could not find analytics button:', err.message);
  }

  // Click "Forensics" to expand the incident details
  try {
    const forensicsBtn = await page.getByRole('button', { name: 'Forensics' }).first();
    if (await forensicsBtn.isVisible()) {
      console.log('Expanding incident forensics card...');
      await forensicsBtn.click();
      await page.waitForTimeout(500);
    }
  } catch (_) {}

  const screenshotPath = path.join(OUT_DIR, 'preview_health_analytics_hourly_and_incidents.png');
  await page.screenshot({ path: screenshotPath, fullPage: true });
  console.log('📸 Successfully captured:', screenshotPath);

  await browser.close();
}

capture().catch((err) => {
  console.error('Capture failed:', err);
  process.exit(1);
});
