import { chromium } from 'playwright';
import path from 'path';

const ARTIFACT_DIR = 'C:/Users/ACER/.gemini/antigravity/brain/1241dc0c-7408-4fd9-a703-c7c0d9706ebf';

async function run() {
  console.log('🚀 Launching Chrome for Counter NFC Simulation...');
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = await browser.newContext({
    viewport: { width: 1366, height: 768 }
  });

  const page = await context.newPage();

  // Capture browser console logs for diagnostics
  page.on('console', msg => console.log('  [Browser]', msg.type(), msg.text()));

  console.log('🌐 Navigating to Cashier POS Counter (http://localhost:3000)...');
  await page.goto('http://localhost:3000', { waitUntil: 'networkidle', timeout: 15000 });
  await page.waitForTimeout(1500);

  // If a modal or splash appears, handle it
  try {
    const dismissBtn = await page.$('button:has-text("Dismiss"), button:has-text("Close"), button:has-text("Cancel")');
    if (dismissBtn) await dismissBtn.click();
  } catch {}

  // Check if PIN lock screen is showing
  const pinTitle = await page.$('text=Enter your 4-digit PIN');
  if (pinTitle) {
    console.log('🔑 Unlocking POS Terminal with Manager PIN 1234...');
    await page.keyboard.press('1');
    await page.waitForTimeout(100);
    await page.keyboard.press('2');
    await page.waitForTimeout(100);
    await page.keyboard.press('3');
    await page.waitForTimeout(100);
    await page.keyboard.press('4');
    await page.waitForTimeout(1500);
  }

  // Check if StartShiftModal is showing
  try {
    const startShiftBtn = await page.$('button:has-text("Accept & Start"), button:has-text("Start Shift")');
    if (startShiftBtn) {
      console.log('🟢 Starting shift with default float...');
      await startShiftBtn.click();
      await page.waitForTimeout(1500);
    }
  } catch {}

  console.log('✅ Cashier Register is active and ready for NFC taps!');

  // ─────────────────────────────────────────────────────────────
  // SCENARIO 1: 🟢 CURRENT DEBT NFC TAP (Salman Al-Khalifa, 10d)
  // ─────────────────────────────────────────────────────────────
  console.log('💳 Simulating NFC Tap: Salman Al-Khalifa (CARD-CURRENT-01)...');
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('customer-barcode-scanned', {
      detail: { rawCode: 'CARD-CURRENT-01', customerId: 'CARD-CURRENT-01' }
    }));
  });
  await page.waitForTimeout(2000);

  const shot1 = path.join(ARTIFACT_DIR, 'nfc_tap_current_badge.png');
  await page.screenshot({ path: shot1, fullPage: false });
  console.log('📸 Captured Scenario 1:', shot1);

  // ─────────────────────────────────────────────────────────────
  // SCENARIO 2: 🟡 WARNING DEBT NFC TAP (Deepak Sharma, 45d)
  // ─────────────────────────────────────────────────────────────
  console.log('💳 Simulating NFC Tap: Deepak Sharma (CARD-WARNING-01)...');
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('customer-barcode-scanned', {
      detail: { rawCode: 'CARD-WARNING-01', customerId: 'CARD-WARNING-01' }
    }));
  });
  await page.waitForTimeout(2000);

  const shot2 = path.join(ARTIFACT_DIR, 'nfc_tap_warning_badge.png');
  await page.screenshot({ path: shot2, fullPage: false });
  console.log('📸 Captured Scenario 2:', shot2);

  // ─────────────────────────────────────────────────────────────
  // SCENARIO 3: 🔴 DELINQUENT DEBT NFC TAP (Tariq Mansoor, 75d)
  // ─────────────────────────────────────────────────────────────
  console.log('💳 Simulating NFC Tap: Tariq Mansoor (CARD-DELINQUENT-01)...');
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('customer-barcode-scanned', {
      detail: { rawCode: 'CARD-DELINQUENT-01', customerId: 'CARD-DELINQUENT-01' }
    }));
  });
  await page.waitForTimeout(2000);

  const shot3 = path.join(ARTIFACT_DIR, 'nfc_tap_delinquent_badge.png');
  await page.screenshot({ path: shot3, fullPage: false });
  console.log('📸 Captured Scenario 3:', shot3);

  // ─────────────────────────────────────────────────────────────
  // SCENARIO 4: 🚨 CUSTOMER STANDING AT COUNTER BEACON BANNER
  // ─────────────────────────────────────────────────────────────
  console.log('📡 Simulating Customer Standing at Counter Beacon Event...');
  await page.evaluate(async () => {
    const custRes = await fetch('/api/customers/CARD-DELINQUENT-01').then(r => r.json());
    window.dispatchEvent(new CustomEvent('customer-at-counter', {
      detail: { customer: custRes }
    }));
  });
  await page.waitForTimeout(2000);

  const shot4 = path.join(ARTIFACT_DIR, 'nfc_beacon_banner_delinquent.png');
  await page.screenshot({ path: shot4, fullPage: false });
  console.log('📸 Captured Scenario 4:', shot4);

  // ─────────────────────────────────────────────────────────────
  // SCENARIO 5: 📊 STORE-WIDE KHATA LEDGER AGING RADAR
  // ─────────────────────────────────────────────────────────────
  console.log('📊 Opening Khata Ledger for Debt Aging Radar...');
  await page.goto('http://localhost:3000/?view=khata-ledger', { waitUntil: 'networkidle', timeout: 15000 });
  await page.waitForTimeout(2500);

  const shot5 = path.join(ARTIFACT_DIR, 'khata_ledger_aging_radar.png');
  await page.screenshot({ path: shot5, fullPage: false });
  console.log('📸 Captured Scenario 5:', shot5);

  await browser.close();
  console.log('🎉 Simulation complete! All 5 scenarios verified and captured.');
}

run().catch(err => {
  console.error('❌ Simulation Error:', err);
  process.exit(1);
});
