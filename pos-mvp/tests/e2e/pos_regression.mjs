// Pre-production Playwright POS Regression Gate (built dist/ against local :3000)
import assert from 'assert';
import { spawn } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const API_BASE = process.env.POS_API_BASE || 'http://127.0.0.1:3000';
const PREVIEW_PORT = Number(process.env.POS_PREVIEW_PORT || 4173);
const TARGET_URL = process.env.POS_TEST_URL || `http://127.0.0.1:${PREVIEW_PORT}/`;

async function waitForServer(url, attempts = 25) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function runE2E() {
  // Confirm backend node is reachable
  const apiHealthy = await waitForServer(`${API_BASE}/api/health`, 5);
  assert.strictEqual(apiHealthy, true, `Local backend ${API_BASE} must be running before E2E gate`);

  let previewProc = null;
  if (!process.env.POS_TEST_URL) {
    previewProc = spawn('cmd.exe', ['/c', `npx vite preview --port ${PREVIEW_PORT} --host 127.0.0.1`], {
      cwd: process.cwd(),
      stdio: 'ignore',
    });
    const up = await waitForServer(TARGET_URL);
    assert.strictEqual(up, true, `Failed to start vite preview at ${TARGET_URL}`);
  }

  let browser;
  try {
    browser = await chromium
      .launch({ headless: true, channel: 'chrome' })
      .catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    const pageErrors = [];
    const server500s = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 500) server500s.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(TARGET_URL, { waitUntil: 'networkidle' });
    await page.evaluate((apiBase) => {
      localStorage.removeItem('layali_multi_cart_v1');
      localStorage.setItem('master_server_url', apiBase);
    }, API_BASE);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(600);

    // 1. Unlock PIN & Open Register if prompted
    if ((await page.locator('text=Enter your 4-digit PIN to unlock').count()) > 0) {
      for (const digit of ['1', '2', '3', '4']) {
        await page.locator('button', { hasText: new RegExp(`^${digit}$`) }).click();
      }
      await page.waitForTimeout(1000);
    }
    const acceptBtn = page.locator('button', { hasText: /Accept & Start/i });
    if ((await acceptBtn.count()) > 0) {
      await acceptBtn.click();
    }
    await page.locator('button', { hasText: 'Biscuits .050' }).first().waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForTimeout(400);

    // 2. Stay-Put Multi-Cart + Multi-NFC Resolution & Manual Switch Bar
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('sunmi-nfc-scan', { detail: { nfcId: '04D5D532D72A81' } })));
    await page.waitForTimeout(450);
    await page.locator('button', { hasText: 'Biscuits .050' }).first().click();

    // Tapping a second card during active checkout parks/creates Cart 2 WITHOUT stealing focus from Cart 1
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('sunmi-nfc-scan', { detail: { nfcId: '049D8932D72A81' } })));
    await page.waitForTimeout(450);
    assert.strictEqual((await page.locator('[role="tab"]').count()) >= 2, true, 'Expected >= 2 tabs in multi-cart strip');
    await page.locator('[role="tab"][aria-selected="true"]', { hasText: /Anees/i }).waitFor({ state: 'visible', timeout: 3000 });

    // Cashier switches manually when ready
    await page.locator('[role="tab"]', { hasText: /RAJEESH NIC/i }).click();
    await page.locator('button', { hasText: 'Cake 100' }).first().click();
    await page.locator('[role="tab"]', { hasText: /Anees/i }).click();
    await page.locator('[role="tab"][aria-selected="true"]', { hasText: /Anees/i }).waitFor({ state: 'visible', timeout: 3000 });

    // 3. Dynamic Credit Account Allocation Verification
    await page.locator('button', { hasText: /^CREDIT/i }).first().click();
    await page.locator('text=Personal Khata Account').first().waitFor({ state: 'visible', timeout: 3000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    await page.locator('[role="tab"]', { hasText: /RAJEESH NIC/i }).click();
    await page.locator('button', { hasText: /^CREDIT/i }).first().click();
    await page.locator('text=Rajesh ajith mess').first().waitFor({ state: 'visible', timeout: 3000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // 4. Core Modals Smoke Check (Sale, Search F12, Previous Bills F9)
    await page.locator('button', { hasText: /^SALE/i }).first().click();
    await page.locator('text=Select payment method').first().waitFor({ state: 'visible', timeout: 3000 });
    await page.locator('.modal-overlay-print button:has(svg.lucide-x), .modal-overlay-print button:has-text("Cancel")').first().click();

    await page.locator('button', { hasText: /^Search$/i }).first().click();
    await page.locator('text=Tap to add').first().waitFor({ state: 'visible', timeout: 3000 });
    await page.keyboard.press('Escape');

    await page.locator('button', { hasText: /Bills \[F9\]/i }).first().click();
    await page.locator('text=Previous Bills').first().waitFor({ state: 'visible', timeout: 4000 });
    await page.locator('button[title="Close [ESC]"]').first().click();

    // 5. Sunmi Viewport & GPU Integrity Assertions
    const gpuAndLayout = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      backdropBlurCount: Array.from(document.querySelectorAll('*')).filter((el) => {
        const s = getComputedStyle(el);
        return (s.backdropFilter && s.backdropFilter !== 'none') || (s.webkitBackdropFilter && s.webkitBackdropFilter !== 'none');
      }).length,
    }));

    assert.strictEqual(gpuAndLayout.overflowX, false, 'Horizontal overflow detected at 1280x800');
    assert.strictEqual(gpuAndLayout.backdropBlurCount, 0, 'Backdrop filter blur detected (Sunmi GPU violation)');
    assert.deepStrictEqual(pageErrors, [], `Unhandled page errors: ${pageErrors.join('; ')}`);
    assert.deepStrictEqual(server500s, [], `HTTP 5xx errors: ${server500s.join('; ')}`);

    console.log('✅ Playwright POS Pre-Production E2E Gate: ALL CHECKS PASSED (0 errors, 0 blurs, 0 overflows).');
  } finally {
    if (browser) await browser.close();
    if (previewProc?.pid) {
      try {
        spawn('taskkill', ['/pid', String(previewProc.pid), '/f', '/t'], { stdio: 'ignore' });
      } catch {}
    }
  }
}

runE2E().catch((err) => {
  console.error('❌ E2E Gate Failed:', err);
  process.exit(1);
});
