// pos-mvp/scripts/take_screenshots.mjs
import { chromium } from 'playwright';
import path from 'path';
import fs from 'fs';

const OUT_DIR = path.resolve('C:/Users/ACER/.gemini/antigravity/brain/58731508-f2b1-4a40-96cb-dd0e6753e404');

async function capture() {
  console.log('Launching browser...');
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }
  });

  const page = await context.newPage();
  console.log('Navigating to dashboard...');
  await page.goto('https://askar-admin-dashboard.layali-askar-pos.workers.dev', { waitUntil: 'networkidle' });

  // Enter PIN 9999
  console.log('Entering PIN 9999...');
  try {
    const pinInputs = await page.$$('input[type="password"], input[type="text"]');
    if (pinInputs.length > 0) {
      await pinInputs[0].fill('9999');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1500);
    }
  } catch (e) {
    console.log('PIN entry bypass/already logged in:', e.message);
  }

  // 1. Retail Intelligence Screenshot
  console.log('Navigating to Retail Intelligence...');
  await page.goto('https://askar-admin-dashboard.layali-askar-pos.workers.dev/?tab=store_analytics', { waitUntil: 'networkidle' });
  await page.waitForTimeout(2000);
  const path1 = path.join(OUT_DIR, 'preview_retail_intelligence.png');
  await page.screenshot({ path: path1, fullPage: false });
  console.log('Saved:', path1);

  // 2. Chaos & Resilience Harbor Screenshot
  console.log('Navigating to Chaos & Resilience...');
  await page.goto('https://askar-admin-dashboard.layali-askar-pos.workers.dev/?tab=resilience', { waitUntil: 'networkidle' });
  await page.waitForTimeout(2000);
  const path2 = path.join(OUT_DIR, 'preview_chaos_resilience.png');
  await page.screenshot({ path: path2, fullPage: false });
  console.log('Saved:', path2);

  // 3. System Health Screenshot
  console.log('Navigating to System Health...');
  await page.goto('https://askar-admin-dashboard.layali-askar-pos.workers.dev/?tab=health', { waitUntil: 'networkidle' });
  await page.waitForTimeout(2000);
  const path3 = path.join(OUT_DIR, 'preview_system_health.png');
  await page.screenshot({ path: path3, fullPage: false });
  console.log('Saved:', path3);

  await browser.close();
  console.log('Screenshots capture completed successfully.');
}

capture().catch(err => {
  console.error('Screenshot capture error:', err);
  process.exit(1);
});
