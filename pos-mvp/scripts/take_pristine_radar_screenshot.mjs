import { chromium } from 'playwright';
import path from 'path';

const ARTIFACT_DIR = 'C:/Users/ACER/.gemini/antigravity/brain/1241dc0c-7408-4fd9-a703-c7c0d9706ebf';

async function run() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  await page.goto('http://localhost:3000/?view=khata-ledger', { waitUntil: 'networkidle', timeout: 15000 });
  await page.waitForTimeout(2000);

  const shot = path.join(ARTIFACT_DIR, 'khata_ledger_pristine_post_purge.png');
  await page.screenshot({ path: shot, fullPage: false });
  console.log('📸 Captured Pristine Radar Screenshot:', shot);

  await browser.close();
}

run().catch(console.error);
